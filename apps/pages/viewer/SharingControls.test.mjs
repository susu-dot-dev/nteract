import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", {
  url: "http://localhost/p/page-a",
  pretendToBeVisual: true,
});
const saved = new Map();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  location: dom.window.location,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const originalFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = originalFetch;
  dom.window.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
});
const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./SharingControls.tsx", import.meta.url))],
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
const { SharingControls } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);
const { createElement, act, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const session = (pageId = "page-a", principal = "account-a") => ({
  pageId,
  identity: { principal },
  canManageAccess: true,
  access: { canRead: true, role: "owner", revision: 1 },
});
const ledger = (revision = 1, principal = "account-a") => ({
  owner: { principal, displayName: `${principal} owner` },
  access: { canManageAccess: true, revision },
  members: [],
  invites: [],
});
const json = (body, status = 200) => Response.json(body, { status });
function deferred() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
async function fixture(
  t,
  fetch,
  { current = session(), inheritedProject, onMoveToProject, strict = false } = {},
) {
  globalThis.fetch = (url, options) =>
    url.startsWith("/api/link-preview?")
      ? json({ snapshot: null, revision: 0 })
      : fetch(url, options);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let props = { session: current, inheritedProject, onMoveToProject };
  const render = () =>
    root.render(
      strict
        ? createElement(StrictMode, null, createElement(SharingControls, props))
        : createElement(SharingControls, props),
    );
  await act(render);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  return {
    container,
    current,
    async render(next = current) {
      props = { session: next, inheritedProject, onMoveToProject };
      await act(render);
    },
    async toggle() {
      await act(() => container.querySelector('button[aria-haspopup="dialog"]').click());
    },
    async manage() {
      await act(() => container.querySelector(".share-access-entry").click());
    },
    async settle(response, value) {
      await act(async () => {
        response.resolve(value);
        await response.promise;
      });
    },
  };
}

test("preloads on mount and opens repeatedly without blanking or fetching again", async (t) => {
  let calls = 0;
  const withMember = () => ({
    ...ledger(),
    members: [{ principal: "user:alice", displayName: "Alice", role: "viewer" }],
  });
  const f = await fixture(t, async () => {
    calls++;
    return json(withMember());
  });
  assert.equal(calls, 1);
  assert.equal(f.container.querySelector('[role="dialog"]'), null);
  for (let i = 0; i < 3; i++) {
    await f.toggle();
    await f.manage();
    assert.match(f.container.textContent, /account-a owner/);
    assert.doesNotMatch(f.container.textContent, /Loading/);
    await f.toggle();
  }
  assert.equal(calls, 1);
});

test("temporary preload failure surfaces retry and recovers without losing owner controls", async (t) => {
  const preload = deferred(),
    retry = deferred();
  let calls = 0;
  const f = await fixture(t, () => (++calls === 1 ? preload.promise : retry.promise));
  await f.toggle();
  assert.match(f.container.textContent, /Loading sharing settings/);
  await f.settle(preload, json({ error: "Sharing is temporarily unavailable" }, 503));
  assert.doesNotMatch(f.container.textContent, /Only the owner/);
  assert.match(f.container.querySelector('[role="alert"]').textContent, /temporarily unavailable/);
  const button = [...f.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Retry sharing settings",
  );
  await act(() => button.click());
  await f.settle(
    retry,
    json({
      ...ledger(),
      members: [{ principal: "user:alice", displayName: "Alice", role: "viewer" }],
    }),
  );
  assert.equal(f.container.querySelector('[role="alert"]'), null);
  assert.ok(f.container.querySelector(".share-access-entry"));
  assert.equal(calls, 2);
});

test("a write completing while closed updates the cache and keeps busy on reopen", async (t) => {
  const response = deferred();
  let gets = 0,
    posts = 0,
    current = organizationLedger(null);
  const f = await fixture(t, (_url, options) => {
    if (options.method === "POST") {
      posts++;
      return response.promise;
    }
    gets++;
    return Promise.resolve(json(current));
  });
  await f.toggle();
  await f.manage();
  await choose(linkSelect(f.container), "org:org-acme");
  await f.toggle();
  await f.toggle();
  await f.manage();
  assert.equal(linkSelect(f.container).disabled, true);
  assert.equal(posts, 1);
  await f.toggle();
  current = organizationLedger({ role: "viewer" }, { revision: 2 });
  await f.settle(response, json({ revision: 2 }));
  await flush();
  await f.toggle();
  await f.manage();
  assert.equal(linkSelect(f.container).value, "org:org-acme");
  assert.equal(gets, 2, "the change reads the list again");
});

test("an applied change says so when the list can't be read again", async (t) => {
  let applied = false;
  const f = await fixture(t, async (_url, options) => {
    if (options.method === "POST") {
      applied = true;
      return json({ revision: 2 });
    }
    return applied
      ? json({ error: "Unavailable" }, 503)
      : json({
          ...ledger(),
          members: [{ principal: "user:alice", displayName: "Alice", role: "viewer" }],
        });
  });
  await f.toggle();
  await f.manage();
  await choose(f.container.querySelector('select[aria-label="Role for Alice"]'), "editor");
  await flush();
  assert.match(f.container.textContent, /Access updated, but the list could not be refreshed/);
  assert.match(f.container.textContent, /Retry sharing settings/);
});

test("account/Page switch never renders the previous private ledger or its delayed response", async (t) => {
  const delayed = deferred();
  const withMember = (rev, principal) => ({
    ...ledger(rev, principal),
    members: [{ principal: "user:alice", displayName: "Alice", role: "viewer" }],
  });
  const f = await fixture(t, (url) =>
    url.endsWith("page-a") ? delayed.promise : Promise.resolve(json(withMember(2, "account-b"))),
  );
  await f.toggle();
  await f.render(session("page-b", "account-b"));
  assert.equal(f.container.querySelector('[role="dialog"]'), null);
  await f.toggle();
  await f.settle(delayed, json(withMember()));
  await f.manage();
  assert.match(f.container.textContent, /account-b owner/);
  assert.doesNotMatch(f.container.textContent, /account-a owner/);
});

test("session access loss clears cached rows and restoration preloads again", async (t) => {
  let calls = 0;
  const withMember = () => ({
    ...ledger(),
    members: [{ principal: "user:alice", displayName: "Alice", role: "viewer" }],
  });
  const f = await fixture(t, async () => {
    calls++;
    return json(withMember());
  });
  await f.toggle();
  f.current.authRequired = true;
  await f.render();
  assert.doesNotMatch(f.container.textContent, /account-a owner/);
  assert.equal(f.container.querySelector("form"), null);
  f.current.authRequired = false;
  await f.render();
  await f.manage();
  assert.match(f.container.textContent, /account-a owner/);
  assert.equal(calls, 2);
});

test("an access error exposes retry without cached owner controls", async (t) => {
  let failure = true;
  const f = await fixture(t, async () =>
    failure
      ? json({ error: "Sharing access was removed" }, 403)
      : json({
          ...ledger(),
          members: [{ principal: "user:alice", displayName: "Alice", role: "viewer" }],
        }),
  );
  await f.toggle();
  assert.match(f.container.textContent, /Sharing access was removed/);
  assert.equal(f.container.querySelector("form"), null);
  failure = false;
  const retry = [...f.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Retry sharing settings",
  );
  await act(() => retry.click());
  await f.manage();
  assert.match(f.container.textContent, /account-a owner/);
});

test("StrictMode effect restart can still preload sharing", async (t) => {
  const f = await fixture(
    t,
    async () =>
      json({
        ...ledger(),
        members: [{ principal: "user:alice", displayName: "Alice", role: "viewer" }],
      }),
    { strict: true },
  );
  await f.toggle();
  await f.manage();
  assert.match(f.container.textContent, /account-a owner/);
  assert.doesNotMatch(f.container.textContent, /Loading/);
});

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const acme = { id: "org-acme", name: "Acme Research" };
const organizationLedger = (stored, { revision = 1, proof = "verified" } = {}) => ({
  ...ledger(revision),
  organizationOptions: proof === "verified" ? [acme] : [],
  organizationProof: { [acme.id]: proof },
  organizationAccess: stored ? { ...acme, ...stored } : null,
  ...(stored && { organizationAccessOwnerVerified: proof === "verified" }),
});
const linkSelect = (container) => container.querySelector(".page-domain-sharing select");
const roleSelect = (container) => container.querySelector(".page-organization-role");
async function choose(select, value) {
  await act(() => {
    select.value = value;
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
}

test("an owner shares with an organization, sets its role, and Restricted withdraws it", async (t) => {
  const posts = [];
  let current = organizationLedger(null);
  const f = await fixture(t, async (_url, options) => {
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      posts.push(body);
      current = organizationLedger(body.organization_id ? { role: body.role } : null, {
        revision: current.access.revision + 1,
      });
      return json({ revision: current.access.revision });
    }
    return json(current);
  });
  await f.toggle();
  await f.manage();
  assert.deepEqual(
    [...linkSelect(f.container).options].map((option) => option.textContent),
    ["Restricted", "Anyone in Acme Research with the link"],
  );
  assert.equal(roleSelect(f.container), null);
  await choose(linkSelect(f.container), "org:org-acme");
  await flush();
  const { action, organization_id, role } = posts[0];
  assert.deepEqual(
    { action, organization_id, role },
    { action: "set_organization_access", organization_id: acme.id, role: "viewer" },
  );
  assert.equal(linkSelect(f.container).value, "org:org-acme");
  assert.match(f.container.textContent, /Can view\. Members of Acme Research who sign in/);
  await choose(roleSelect(f.container), "editor");
  await flush();
  assert.equal(posts[1].action, "set_organization_access");
  assert.equal(posts[1].organization_id, acme.id);
  assert.equal(posts[1].role, "editor");
  assert.match(f.container.textContent, /Can edit\. Members of Acme Research/);
  await choose(linkSelect(f.container), "");
  await flush();
  assert.deepEqual(
    { action: posts[2].action, organization_id: posts[2].organization_id },
    { action: "set_organization_access", organization_id: null },
  );
  assert.equal(linkSelect(f.container).value, "");
  assert.equal(roleSelect(f.container), null);
});

test("an organization the owner can no longer prove stays shared, with sign-in and Restricted", async (t) => {
  const f = await fixture(t, async () =>
    json(organizationLedger({ role: "commenter" }, { proof: "expired" })),
  );
  await f.toggle();
  await f.manage();
  assert.equal(linkSelect(f.container).value, "org:org-acme");
  assert.equal(linkSelect(f.container).options[1].disabled, true);
  assert.equal(roleSelect(f.container).disabled, true);
  const note = f.container.querySelector(".page-domain-sharing-note");
  assert.match(note.textContent, /membership in Acme Research needs confirming/);
  assert.match(note.textContent, /Members of Acme Research can still open this Page/);
  assert.ok([...note.querySelectorAll("a")].some((a) => a.textContent === "Sign in again"));
});

test("an owner who belongs to no organization and has no grant sees no link access row", async (t) => {
  const f = await fixture(t, async () => json(organizationLedger(null, { proof: "missing" })));
  await f.toggle();
  await flush();
  assert.equal(f.container.querySelector(".share-access-entry"), null);
  assert.equal(f.container.querySelector(".page-domain-sharing"), null);
});

test("Copy link keeps the slug the address shows for this Page, and adds none", async (t) => {
  const pageId = "1a160b47-6df1-4983-81eb-489ca5a26812";
  const other = "2b160b47-6df1-4983-81eb-489ca5a26812";
  const copied = [];
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value) => copied.push(value) },
  });
  t.after(() => {
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else delete navigator.clipboard;
    dom.window.history.replaceState(null, "", "/p/page-a");
  });
  const f = await fixture(t, async () => json(ledger()), { current: session(pageId) });
  for (const [address, expected] of [
    [`/p/${pageId}`, `http://localhost/p/${pageId}`],
    [`/p/${pageId}/Some-Title`, `http://localhost/p/${pageId}/Some-Title`],
    [`/p/${pageId}/Some-Title#goals`, `http://localhost/p/${pageId}/Some-Title`],
    // An address naming another Page lends this one no slug.
    [`/p/${other}/Some-Title`, `http://localhost/p/${pageId}`],
  ]) {
    dom.window.history.replaceState(null, "", address);
    await f.toggle();
    const copy = f.container.querySelector('button[aria-label="Copy link"]');
    await act(async () => copy.click());
    assert.equal(copied.at(-1), expected, address);
    await f.toggle();
  }
});

test("the owner can distinguish bare account grants and people who share a name", async (t) => {
  const ids = ["0a500000-0000-4000-8000-000000000001", "0a500000-0000-4000-8000-000000000002"];
  const members = ids.map((id) => ({ principal: `user:authsu:${id}`, role: "viewer" }));
  const f = await fixture(t, () => json({ ...ledger(), members }));
  await f.toggle();
  await f.manage();
  const names = () =>
    [...f.container.querySelectorAll("[data-sharing-person] strong")].map((e) => e.textContent);
  assert.deepEqual(
    names().slice(1),
    ids.map((id) => `Account ${id}`),
  );
  for (const member of members) member.displayName = "Alex";
  const named = await fixture(t, () => json({ ...ledger(), members }));
  await named.toggle();
  await named.manage();
  const rows = [...named.container.querySelectorAll("[data-sharing-person]")].slice(1);
  assert.deepEqual(
    rows.map((e) => e.querySelector("strong").textContent),
    ["Alex", "Alex"],
  );
  assert.deepEqual(
    rows.map((e) => e.querySelector("span").textContent),
    ids.map((id) => `Account ${id}`),
  );
  assert.deepEqual(
    [...named.container.querySelectorAll('button[aria-label^="Remove Alex"]')].map((button) =>
      button.getAttribute("aria-label"),
    ),
    ids.map((id) => `Remove Alex, Account ${id}`),
  );
});

test("unique named collaborators omit account IDs from text, tooltips, and aria-labels", async (t) => {
  const members = [
    {
      principal: "user:authsu:06006509-12e6-4071-8387-e5721df0beaa",
      role: "editor",
      displayName: "Jean Du Plessis",
    },
    {
      principal: "user:authsu:4dfe774d-a9a5-4bb0-a280-f2a64964f6c5",
      role: "viewer",
      displayName: "Igor Šćekić",
    },
  ];
  const f = await fixture(t, () => json({ ...ledger(), members }));
  await f.toggle();
  await f.manage();
  const rows = [...f.container.querySelectorAll("[data-sharing-row]")].slice(1);
  assert.deepEqual(
    rows.map((row) => row.querySelector("[data-sharing-person] strong").textContent),
    ["Jean Du Plessis", "Igor Šćekić"],
  );
  assert.deepEqual(
    rows.map((row) => row.querySelector("[data-sharing-person] span").textContent),
    ["", ""],
  );
  // Reveal row titles via hover and verify no Account UUID appears anywhere.
  const rowProps = (node) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))];
  for (const row of rows) await act(() => rowProps(row).onPointerEnter());
  assert.deepEqual(
    rows.map((row) => row.getAttribute("title")),
    ["Jean Du Plessis", "Igor Šćekić"],
  );
  assert.deepEqual(
    rows.map((row) => row.querySelector("button").getAttribute("aria-label")),
    ["Remove Jean Du Plessis", "Remove Igor Šćekić"],
  );
  assert.deepEqual(
    rows.map((row) => row.querySelector("button").getAttribute("title")),
    ["Remove Jean Du Plessis", "Remove Igor Šćekić"],
  );
  assert.doesNotMatch(f.container.innerHTML, /Account /);
});

test("a collaborator sharing the owner's display name shows an account ID", async (t) => {
  const id = "06006509-12e6-4071-8387-e5721df0beaa";
  const base = ledger();
  const f = await fixture(t, () =>
    json({
      ...base,
      owner: { principal: "account-a", displayName: "Kyle Kelley" },
      members: [
        {
          principal: `user:authsu:${id}`,
          role: "viewer",
          displayName: "kyle kelley",
        },
      ],
    }),
  );
  await f.toggle();
  await f.manage();
  const person = f.container.querySelectorAll("[data-sharing-person]")[1];
  assert.equal(person.querySelector("strong").textContent, "kyle kelley");
  assert.equal(person.querySelector("span").textContent, `Account ${id}`);
  assert.ok(f.container.querySelector(`button[aria-label="Remove kyle kelley, Account ${id}"]`));
});

test("Page sharing rows render profile pictures and fall back to the person icon on error or when absent", async (t) => {
  const ownerUrl = "https://avatars.example/owner.png";
  const memberUrl = "https://avatars.example/jesse.png";
  const f = await fixture(t, () =>
    json({
      ...ledger(),
      owner: { principal: "account-a", displayName: "Owner", imageUrl: ownerUrl },
      members: [
        {
          principal: "user:kilo:jesse",
          role: "editor",
          displayName: "Jesse Doe",
          imageUrl: memberUrl,
        },
        { principal: "user:kilo:nophoto", role: "viewer", displayName: "No Photo" },
      ],
    }),
  );
  await f.toggle();
  await f.manage();
  const rows = [...f.container.querySelectorAll("[data-sharing-row]")];
  assert.equal(rows.length, 3, f.container.innerHTML);
  const ownerImg = rows[0].querySelector("img[data-sharing-avatar]");
  const memberImg = rows[1].querySelector("img[data-sharing-avatar]");
  assert.equal(ownerImg?.getAttribute("src"), ownerUrl);
  assert.equal(ownerImg?.getAttribute("referrerpolicy"), "no-referrer");
  assert.equal(memberImg?.getAttribute("src"), memberUrl);
  assert.equal(rows[2].querySelector("img[data-sharing-avatar]"), null);
  assert.ok(rows[2].querySelector("svg"), "absent imageUrl renders the fallback icon");

  // Trigger React's onError handler on the member avatar to verify fallback.
  const reactProps = Object.entries(memberImg).find(([key]) => key.startsWith("__reactProps$"))[1];
  await act(async () => reactProps.onError());
  assert.equal(rows[1].querySelector("img[data-sharing-avatar]"), null);
  assert.ok(rows[1].querySelector("svg"), "errored avatar falls back to the person icon");
});

test("a role change disables controls and a refusal preserves confirmed access", async (t) => {
  const response = deferred();
  const current = {
    ...ledger(),
    members: [
      { principal: "colleague", displayName: "Jesse Doe", role: "viewer" },
      { principal: "other", displayName: "Jessica Roe", role: "editor" },
    ],
  };
  const f = await fixture(t, (_url, options) =>
    options.method === "POST" ? response.promise : json(current),
  );
  await f.toggle();
  await f.manage();
  await flush();
  const role = () => f.container.querySelector('select[aria-label="Role for Jesse Doe"]');
  await choose(role(), "editor");
  assert.equal(role().disabled, true);
  const removes = [...f.container.querySelectorAll('button[aria-label^="Remove"]')];
  assert.equal(removes.length, 2);
  assert.ok(removes.every((button) => button.disabled));
  await act(() => response.resolve(json({ error: "Access changed. Try again." }, 409)));
  await flush();
  assert.equal(role().value, "viewer");
  assert.equal(role().disabled, false);
  assert.match(f.container.textContent, /Access changed/);
  assert.equal(
    f.container.querySelector("[data-sharing-row]").querySelector("select"),
    null,
    "owner row has no role select",
  );
});

for (const role of ["viewer", "commenter", "editor"]) {
  test(`a ${role} can share a link with an agent without seeing owner controls`, async (t) => {
    const current = {
      ...session(),
      canManageAccess: false,
      access: { canRead: true, role, revision: 1 },
    };
    let requests = 0;
    const f = await fixture(
      t,
      async () => {
        requests++;
        return json(ledger());
      },
      { current, inheritedProject: "Field notes" },
    );
    await f.toggle();
    await act(() => window.dispatchEvent(new dom.window.Event("focus")));
    await flush();
    assert.equal(requests, 0);
    assert.doesNotMatch(f.container.textContent, /Loading sharing settings/);
    assert.match(f.container.textContent, /Only the Page creator can change sharing/);
    assert.match(f.container.textContent, /People with access to Field notes/);
    assert.doesNotMatch(
      f.container.textContent,
      /Jesse Doe|Manage access|Link preview|Copy as Markdown/,
    );
    assert.ok(f.container.querySelector('button[aria-label="Copy link"]'));
    assert.equal(f.container.querySelector(".share-agent"), null);
    assert.equal(f.container.querySelector(".share-heading span").textContent.toLowerCase(), role);
    assert.equal(f.container.querySelector('select[aria-label^="Role for"]'), null);
  });
}

test("unknown member roles are not editable", async (t) => {
  const f = await fixture(t, () =>
    json({
      ...ledger(),
      members: [{ principal: "future", displayName: "Future colleague", role: "future-role" }],
    }),
  );
  await f.toggle();
  await flush();
  await f.manage();
  assert.equal(f.container.querySelector('select[aria-label="Role for Future colleague"]'), null);
});

test("a clipboard retry succeeds independently of access errors", async (t) => {
  const before = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let failed = false;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async () => {
        if (!failed) {
          failed = true;
          throw Error("clipboard denied");
        }
      },
    },
  });
  t.after(() => {
    if (before) Object.defineProperty(navigator, "clipboard", before);
    else delete navigator.clipboard;
  });
  const f = await fixture(t, async () => json({ error: "Sharing settings unavailable" }, 503), {
    current: session("1a160b47-6df1-4983-81eb-489ca5a26812"),
  });
  await f.toggle();
  const copy = f.container.querySelector('button[aria-label="Copy link"]');
  await act(async () => copy.click());
  assert.equal(failed, true);
  assert.match(f.container.textContent, /Could not copy the link/);
  await act(async () => copy.click());
  assert.doesNotMatch(f.container.textContent, /Could not copy the link/);
  assert.match(f.container.querySelector(".share-heading").textContent, /Link copied/);
  assert.match(f.container.textContent, /Retry sharing settings/);
});

test("an open collaborator panel starts fetching settings only after promotion", async (t) => {
  const current = { ...session(), canManageAccess: false };
  let reads = 0;
  const f = await fixture(
    t,
    async () => {
      reads++;
      return json({
        ...ledger(),
        members: [{ principal: "user:alice", displayName: "Alice", role: "viewer" }],
      });
    },
    { current },
  );
  await f.toggle();
  assert.equal(reads, 0);
  current.canManageAccess = true;
  await f.render();
  assert.equal(reads, 1);
  await f.manage();
  current.canManageAccess = false;
  await f.render();
  assert.equal(f.container.querySelector(".share-overview").hidden, false);
  assert.doesNotMatch(f.container.textContent, /account-a owner|Manage access/);
});

test("SharingControls does not show parent-Page inheritance messages or notes", async (t) => {
  const parentId = "00000000-0000-4000-8000-0000000000bb";
  const f = await fixture(t, () =>
    json({
      ...ledger(),
      inheritedFrom: [
        {
          page_id: parentId,
          title: "Architecture Handbook",
          members: 2,
          invites: 0,
          organizationAccess: null,
        },
      ],
      inheritedFromUnavailable: true,
    }),
  );
  await f.toggle();
  await flush();
  assert.doesNotMatch(f.container.textContent, /Parent: Architecture Handbook/);
  assert.doesNotMatch(f.container.textContent, /Inherited from Architecture Handbook/);
  assert.doesNotMatch(f.container.textContent, /Couldn't check access inherited from parent Pages/);
  assert.equal(f.container.querySelector(".share-access-entry"), null);

  const collab = {
    ...session(),
    canManageAccess: false,
    access: { canRead: true, role: "viewer", source: "parent", revision: 1 },
  };
  const g = await fixture(t, () => json(ledger()), { current: collab });
  await g.toggle();
  assert.doesNotMatch(g.container.textContent, /Your access is inherited from a parent Page/);
});

test("SharingControls simplifies standalone authsu Pages, hides empty Manage access, and offers Move to a Project", async (t) => {
  let moved = 0;
  const f = await fixture(
    t,
    () =>
      json({
        ...ledger(),
        individualSharing: false,
        standaloneSharing: false,
      }),
    {
      onMoveToProject: () => {
        moved += 1;
      },
    },
  );
  await f.toggle();
  await flush();
  assert.match(f.container.textContent, /This page is private\./);
  assert.match(
    f.container.textContent,
    /Standalone Pages can’t be shared with other people\. Move this Page into a Project/,
  );
  assert.equal(f.container.querySelector(".share-access-entry"), null);
  assert.ok(f.container.querySelector("#page-agent-role"));
  assert.equal(f.container.querySelector(".project-actions a")?.getAttribute("href"), "/connect");
  assert.ok(f.container.querySelector('.project-actions button[aria-label="Copy Page link"]'));
  const moveBtn = [...f.container.querySelectorAll("button")].find((btn) =>
    btn.textContent.includes("Move to a Project"),
  );
  assert.ok(moveBtn, "offers Move to a Project action");
  await act(() => moveBtn.click());
  assert.equal(moved, 1);
  assert.equal(f.container.querySelector(".page-sharing-popover"), null);

  // Legacy standalone Pages with pre-existing direct collaborators still show Manage access.
  const legacy = await fixture(t, () =>
    json({
      ...ledger(),
      individualSharing: false,
      standaloneSharing: false,
      members: [{ principal: "user:authsu:bob", displayName: "Bob", role: "viewer" }],
    }),
  );
  await legacy.toggle();
  await flush();
  assert.ok(legacy.container.querySelector(".share-access-entry"));
});

test("SharingControls on Project Pages uses a single editable Permissions section with Go to project link and Project default / override options", async (t) => {
  const posts = [];
  const projectId = "prj_3b160b47-6df1-4983-81eb-489ca5a26812";
  const projectHref = `/project/${projectId}/Product-Specs`;
  let currentPeopleOverride = null;
  let currentAgentOverride = null;
  const f = await fixture(
    t,
    async (_url, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(options.body);
        posts.push(body);
        if (body.action === "set_people_role_override") currentPeopleOverride = body.role;
        if (body.action === "set_agent_role_override") currentAgentOverride = body.role;
        return json({ revision: posts.length + 1 });
      }
      return json({
        ...ledger(posts.length + 1),
        individualSharing: false,
        standaloneSharing: false,
        projectId,
        projectOrganizationAccess: { id: "org-acme", name: "Acme", role: "commenter" },
        projectPeopleRole: "contractor",
        peopleRoleOverride: currentPeopleOverride,
        agentPolicyPreset: "own_pages",
        agentRoleOverride: currentAgentOverride,
      });
    },
    { inheritedProject: "Product Specs" },
  );
  await f.toggle();
  await flush();

  // No dead-end Manage access button, Link preview, or legacy robot hint box.
  assert.equal(f.container.querySelector(".share-access-entry"), null);
  assert.equal(f.container.querySelector(".page-preview-entry"), null);
  assert.equal(f.container.querySelector(".published-preview"), null);
  assert.equal(f.container.querySelector(".share-agent"), null);

  // Exactly one link to the Project page, beside the top visibility statement.
  const visibility = f.container.querySelector(".project-visibility");
  assert.ok(visibility);
  assert.match(visibility.textContent, /This project is shared with Acme\./);
  assert.equal(visibility.querySelector("strong")?.textContent, "Acme");
  const settingsLinks = [...f.container.querySelectorAll('a[href^="/project/"]')];
  assert.equal(settingsLinks.length, 1);
  assert.equal(settingsLinks[0].textContent, "Go to project");
  assert.equal(settingsLinks[0].getAttribute("href"), projectHref);

  // Permissions section is always visible directly with People + Agents, swatches, and From project tags.
  const defaults = f.container.querySelector(".project-defaults");
  const actions = f.container.querySelector(".project-actions");
  assert.ok(defaults);
  assert.ok(actions);
  assert.equal(defaults.querySelector("h3")?.textContent, "Permissions");
  assert.equal(Boolean(visibility.compareDocumentPosition(defaults) & 4), true);
  assert.equal(Boolean(defaults.compareDocumentPosition(actions) & 4), true);
  assert.equal(
    [...defaults.querySelectorAll("button")].some((b) =>
      ["Override", "Edit", "Clear Overrides", "Reset"].includes(b.textContent),
    ),
    false,
  );
  const peopleSelect = defaults.querySelector("#page-people-role");
  const agentSelect = defaults.querySelector("#page-agent-role");
  assert.ok(peopleSelect);
  assert.ok(agentSelect);
  assert.deepEqual(
    [...defaults.querySelectorAll(".page-permission-source")].map((el) => el.textContent),
    ["From project", "From project"],
  );
  assert.deepEqual(
    [...peopleSelect.options].map((option) => option.textContent),
    ["Project default (Contractor)", "Reader", "Reviewer", "Editor"],
  );
  assert.deepEqual(
    [...agentSelect.options].map((option) => option.textContent),
    [
      "Project default (Contractor)",
      "Reader",
      "Reviewer",
      "Contractor (override)",
      "Co-author",
      "Editor",
    ],
  );

  // Pinning People to Reviewer flips its source tag to Page override and shows saved check.
  await choose(peopleSelect, "commenter");
  assert.deepEqual(posts.at(-1), {
    action: "set_people_role_override",
    role: "commenter",
    expected_revision: 1,
    nonce: posts.at(-1).nonce,
  });
  assert.deepEqual(
    [...defaults.querySelectorAll(".page-permission-source")].map((el) => el.textContent),
    ["Page override", "From project"],
  );
  assert.ok(defaults.querySelector('.project-save-indicator[data-save-state="saved"]'));
  assert.doesNotMatch(f.container.textContent, /Access updated\./);

  // Picking Project default clears the override back to From project.
  await choose(peopleSelect, "");
  assert.equal(posts.at(-1).action, "set_people_role_override");
  assert.equal(posts.at(-1).role, null);
  assert.deepEqual(
    [...defaults.querySelectorAll(".page-permission-source")].map((el) => el.textContent),
    ["From project", "From project"],
  );

  // Compare levels highlights active effective rows.
  await choose(peopleSelect, "viewer");
  await choose(agentSelect, "user_pages");
  const compareBtn = defaults.querySelector(".project-levels-toggle");
  assert.ok(compareBtn);
  await act(async () => compareBtn.click());
  const table = defaults.querySelector(".project-levels-table");
  assert.ok(table);
  assert.equal(table.querySelector('tr[data-people-selected="true"] th')?.textContent, "Reader");
  assert.equal(
    table.querySelector('tr[data-agents-selected="true"] th')?.textContent,
    "Co-author*",
  );

  // Private Project Page keeps Permissions as the heading with Agents as a control row under it.
  const priv = await fixture(
    t,
    async () =>
      json({
        ...ledger(),
        individualSharing: false,
        standaloneSharing: false,
        projectId,
        projectOrganizationAccess: null,
        agentPolicyPreset: "own_pages",
      }),
    { inheritedProject: "Private Vault" },
  );
  await priv.toggle();
  await flush();
  assert.equal(priv.container.querySelector(".share-access-entry"), null);
  assert.equal(priv.container.querySelector("#page-people-role"), null);
  assert.match(priv.container.textContent, /This project is private\./);
  assert.equal(priv.container.querySelectorAll('a[href^="/project/"]').length, 1);
  assert.ok(priv.container.querySelector(`a[href="/project/${projectId}/Private-Vault"]`));
  assert.equal(priv.container.querySelector(".project-defaults h3")?.textContent, "Permissions");
  assert.equal(
    priv.container.querySelector('.project-defaults label[for="page-agent-role"]')?.textContent,
    "Agents",
  );
  assert.ok(
    priv.container.querySelector(
      '.project-defaults label[for="page-agent-role"] .project-role-swatch.is-agents',
    ),
  );
  assert.equal(
    priv.container.querySelector(".page-permission-source")?.textContent,
    "From project",
  );
});
