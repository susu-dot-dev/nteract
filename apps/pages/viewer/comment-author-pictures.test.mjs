import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, useContext } from "react";
import { createRoot } from "react-dom/client";
import { IDENTITY_PROVIDER } from "../identity-provider-id.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { agentProfileKey, userProfileKey } from "../model/profile-subject.ts";
import { DEFAULT_PROFILE_SHARD, signProfileGrant } from "../worker/profile-grants.ts";
import { openProfilesSync } from "../worker/profiles-client.ts";
import {
  createProfilesFixture,
  seedUserProfile,
  seedVerifiedAgentProfile,
} from "../worker/profiles-fixture.mjs";
import {
  EMPTY_SUBJECT_PROFILES,
  PageSubjectProfiles,
  actorPairKey,
  agentSubjectDisplayName,
  liveAccountMenu,
  readProfiles,
  selfOnlyProfiles,
  sessionSubjectTargets,
  subjectDisplayName,
  subjectPictureUrl,
  subjectProfile,
  subjectTargets,
  useSessionSubjectAuthors,
  useSubjectProfiles,
} from "./comment-author-pictures.ts";
import { LocalStore } from "./local-store.ts";
import { SubjectProfilesContext } from "./ProfilePicture.tsx";
import { sourceProfileAuthors } from "./source-profile-targets.ts";
import { resolveProfileBridgeScope } from "./subject-profile-display.ts";
import { attribution } from "./comment-thread-display.ts";
import { subjectAgentProfile } from "./response-values.ts";

const SESSION_SECRET = "comment-author-pictures-test-secret-0123456789abcdef";
const BOT_UUID = "11111111-1111-4111-8111-111111111111";
const BOT_AGENT_ID = formatAgentId(IDENTITY_PROVIDER.AUTHSU, BOT_UUID);

let dbSeq = 0;
const makeStore = () => new LocalStore({ database: `comment-author-pictures-test-${++dbSeq}` });

function waitFor(predicate, { timeoutMs = 4_000, intervalMs = 10, label = "condition" } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = async () => {
      try {
        const value = await predicate();
        if (value) return resolve(value);
      } catch (error) {
        return reject(error);
      }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Timed out waiting for ${label}`));
      }
      setTimeout(() => void check(), intervalMs);
    };
    void check();
  });
}

function setupDom() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    location: dom.window.location,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const root = createRoot(dom.window.document.getElementById("root"));
  return {
    dom,
    root,
    async teardown() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

function createHarness(
  t,
  {
    reader = "reader",
    admit = ({ principals, actors }) => ({ principals, actors }),
    onPageGrants,
  } = {},
) {
  const fixture = createProfilesFixture(t, {
    env: {
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({
        active: "k1",
        keys: { k1: SESSION_SECRET },
      }),
    },
  });
  const env = fixture.env;
  const pageGrantRequests = [];

  const mockFetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const pathname = url.startsWith("http") ? new URL(url).pathname : url;
    const body = init.body ? JSON.parse(String(init.body)) : {};

    const pageMatch = /^\/api\/pages\/([^/]+)\/profile-grants$/.exec(pathname);
    if (pageMatch) {
      const pageId = decodeURIComponent(pageMatch[1]);
      pageGrantRequests.push({ pageId, body });
      if (onPageGrants) {
        const override = await onPageGrants({ pageId, body, attempt: pageGrantRequests.length });
        if (override) return override;
      }
      const admitted = admit({
        pageId,
        principals: body.principals ?? [],
        actors: body.actors ?? [],
      });
      const admittedUsers = new Set(admitted.principals);
      const admittedPairs = new Set(
        admitted.actors.map((a) => actorPairKey(a.principal, a.actorId)),
      );
      const users = (body.principals ?? []).filter((p) => admittedUsers.has(p));
      const notAdmittedPrincipals = (body.principals ?? []).filter((p) => !admittedUsers.has(p));
      const admittedActors = (body.actors ?? []).filter((a) =>
        admittedPairs.has(actorPairKey(a.principal, a.actorId)),
      );
      const notAdmittedActors = (body.actors ?? []).filter(
        (a) => !admittedPairs.has(actorPairKey(a.principal, a.actorId)),
      );
      const userEntries = await Promise.all(users.map(async (p) => [p, await userProfileKey(p)]));
      const agentEntries = await Promise.all(
        admittedActors.map(async ({ principal, actorId }) => [
          actorPairKey(principal, actorId),
          await agentProfileKey(actorId),
        ]),
      );
      const uniqueDocs = [
        ...new Set([...userEntries.map(([, id]) => id), ...agentEntries.map(([, id]) => id)]),
      ];
      let grant = null;
      let exp = null;
      if (uniqueDocs.length > 0) {
        const signed = await signProfileGrant(env, {
          reader,
          pageId,
          shard: DEFAULT_PROFILE_SHARD,
          docs: uniqueDocs,
        });
        grant = signed.token;
        exp = signed.exp;
      }
      return Response.json({
        shard: DEFAULT_PROFILE_SHARD,
        grant,
        exp,
        keys: {
          users: Object.fromEntries(userEntries),
          agentPairs: Object.fromEntries(agentEntries),
        },
        readerPrincipal: reader,
        admittedActors,
        notAdmitted: {
          principals: notAdmittedPrincipals,
          actors: notAdmittedActors,
        },
      });
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  const createSocket = (wsUrl) => {
    const parsed = new URL(wsUrl);
    const shard = parsed.searchParams.get("shard") ?? DEFAULT_PROFILE_SHARD;
    const pair = new WebSocketPair();
    void openProfilesSync(
      env,
      { principal: reader },
      {
        request: new Request("https://pages.test/api/profiles/sync", {
          headers: { upgrade: "websocket" },
        }),
        shard,
      },
    ).then((response) => {
      const doClient = response.webSocket;
      pair[1].addEventListener("message", (event) => doClient.send(event.data));
      pair[1].addEventListener("close", (event) => doClient.close(event.code, event.reason));
      doClient.addEventListener("message", (event) => pair[1].send(event.data));
      doClient.addEventListener("close", (event) => pair[1].close(event.code, event.reason));
      for (const queued of pair[1].sent.splice(0)) doClient.send(queued);
    });
    return pair[0];
  };

  return { fixture, fetch: mockFetch, createSocket, pageGrantRequests };
}

test("Page agent profiles require the exact admitted person and canonical actor pair", () => {
  const agent = { displayName: "Reviewer", pictureUrl: "https://example.test/a", removed: false };
  const user = { displayName: "Alice", pictureUrl: "https://example.test/u", removed: false };
  const profiles = {
    users: { alice: user },
    agents: { "agent:authsu:bot": agent },
    agentPairs: { [actorPairKey("alice", "agent:authsu:bot")]: agent },
  };
  assert.equal(subjectDisplayName(profiles, "alice", "bot"), "Reviewer · Alice");
  assert.equal(subjectDisplayName(profiles, "bob", "bot"), "Agent");
  assert.equal(subjectAgentProfile(profiles, "bob", "agent:authsu:bot"), undefined);
  assert.equal(subjectProfile(profiles, "alice"), user);
  assert.equal(subjectProfile(profiles, "alice", "bot"), agent);
  assert.equal(subjectProfile(profiles, "bob", "bot"), undefined);
  assert.equal(subjectPictureUrl(profiles, "alice"), "https://example.test/u");
  assert.equal(subjectPictureUrl(profiles, "alice", "bot"), "https://example.test/a");
  assert.equal(subjectPictureUrl(profiles, "bob", "bot"), null);
  assert.equal(attribution({ principal: "bob", actor: { id: "bot" } }, profiles).name, "Agent");
  assert.equal(
    attribution({ principal: "alice", actor: { id: "bot" } }, profiles).name,
    "Reviewer",
  );
  assert.equal(agentSubjectDisplayName(EMPTY_SUBJECT_PROFILES, "alice", undefined), "Agent");
  assert.equal(agentSubjectDisplayName(profiles, "alice", undefined), "Agent · Alice");
  assert.equal(agentSubjectDisplayName(profiles, "alice", "bot"), "Reviewer · Alice");

  // selfOnlyProfiles retains only the reader's own user profile, stripping other users and agents.
  const readerOnly = selfOnlyProfiles(
    {
      users: {
        alice: user,
        bob: { displayName: "Bob", pictureUrl: null, removed: false },
      },
      agents: { "agent:authsu:bot": agent },
      agentPairs: { [actorPairKey("alice", "agent:authsu:bot")]: agent },
    },
    "alice",
  );
  assert.deepEqual(readerOnly, { users: { alice: user }, agents: {} });
  assert.equal(subjectProfile(readerOnly, "toString"), undefined);
  assert.equal(subjectDisplayName(readerOnly, "toString"), "Collaborator");
  // A paused Page renders with these: the reader keeps their name, others are neutral.
  assert.equal(
    attribution({ principal: "alice", driver: "Browser" }, readerOnly).name,
    readerOnly.users.alice.displayName,
  );
  assert.equal(
    attribution({ principal: "someone-else", driver: "Browser" }, readerOnly).name,
    "Collaborator",
  );
  assert.equal(selfOnlyProfiles(profiles, "unknown"), null);
  assert.equal(selfOnlyProfiles(profiles, "toString"), null);
  assert.equal(selfOnlyProfiles(null, "alice"), null);
});

test("targets are bounded to named authors and normalize verified actors", () => {
  const result = JSON.parse(
    subjectTargets([
      { principal: "p", actor: { id: "abc" } },
      { principal: "p", actor: { id: "agent:authsu:abc" } },
      { principal: "q", actor: { id: "agent:unknown:abc" } },
      { actor: { id: "abc" } },
    ]),
  );
  assert.deepEqual(result, {
    principals: ["p", "q"],
    actors: [{ principal: "p", actorId: "agent:authsu:abc" }],
  });
});

test("malformed table entries are ignored", () => {
  const profiles = readProfiles({
    users: {
      p: { displayName: "Name", pictureUrl: null, removed: false },
      bad: { displayName: 42, pictureUrl: null, removed: false },
    },
    agents: null,
  });
  assert.equal(profiles.users.p.displayName, "Name");
  assert.equal(profiles.users.bad, undefined);
  assert.equal(Object.keys(profiles.agents).length, 0);
});

test("session targets use authenticated IDs and stable set equality, not display snapshots", () => {
  const session = {
    peers: new Map([
      ["peer", { at: 1, profile: { principal: "person", displayName: "Untrusted" } }],
    ]),
    agentPresence: new Map([["a", { principal: "owner", actor: "raw-id", displayName: "Spoof" }]]),
    agentProgress: new Map(),
    threadActivity: new Map(),
    commentTypingPeers: new Map(),
    actorProfiles: new Map([
      ["actor", { principal: "writer", displayName: "Old" }],
      ["unattested", { principal: "unrelated", displayName: "Old" }],
    ]),
    attestedChanges: new Map([["change", "actor"]]),
    changeIdentities: new Map([
      ["hash", { principal: "owner", actor: "agent:authsu:raw-id", displayName: "Old agent" }],
    ]),
  };
  const before = sessionSubjectTargets(session);
  assert.deepEqual(JSON.parse(before), {
    principals: ["owner", "person", "writer"],
    actors: [{ principal: "owner", actorId: "agent:authsu:raw-id" }],
  });
  session.peers.get("peer").at = 2;
  session.peers.get("peer").profile.displayName = "Different snapshot";
  assert.equal(sessionSubjectTargets(session), before);
  session.commentTypingPeers.set("typing", { profile: { principal: "typist" } });
  assert.ok(JSON.parse(sessionSubjectTargets(session)).principals.includes("typist"));
  assert.equal(subjectDisplayName(null, "person"), "Collaborator");
});

test("useSubjectProfiles syncs live profiles, enforces pair admission, ignores caret motion, and resets on scope change", async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const harness = createHarness(t, {
    reader: "reader",
    admit: ({ principals, actors }) => ({
      principals,
      actors: actors.filter((a) => a.principal === "alice"),
    }),
  });
  await seedUserProfile(harness.fixture, { principal: "alice", displayName: "Alice" });
  await seedVerifiedAgentProfile(harness.fixture, {
    agentId: BOT_AGENT_ID,
    ownerPrincipal: "alice",
    displayName: "Reviewer",
    pictureUrl: null,
  });

  const ui = setupDom();
  t.after(() => ui.teardown());

  const listeners = new Set();
  const session = {
    peers: new Map([["peer", { at: 1, profile: { principal: "alice" } }]]),
    agentPresence: new Map([
      ["a1", { principal: "alice", actor: BOT_UUID }],
      ["a2", { principal: "bob", actor: BOT_UUID }],
    ]),
    agentProgress: new Map(),
    threadActivity: new Map(),
    commentTypingPeers: new Map(),
    actorProfiles: new Map(),
    attestedChanges: new Map(),
    changeIdentities: new Map(),
    watchPresence: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  function Block() {
    const profiles = useContext(SubjectProfilesContext);
    return createElement(
      "span",
      null,
      `${subjectDisplayName(profiles, "alice", BOT_UUID)}|${subjectDisplayName(profiles, "bob", BOT_UUID)}`,
    );
  }

  const options = { fetch: harness.fetch, createSocket: harness.createSocket, store };
  function Page({ pageId }) {
    const authors = useSessionSubjectAuthors(pageId ? session : null);
    const profiles = useSubjectProfiles(pageId, "reader", authors, options);
    return createElement(
      SubjectProfilesContext.Provider,
      { value: profiles },
      createElement(Block),
    );
  }

  await act(async () => ui.root.render(createElement(Page, { pageId: "page-1" })));
  await act(async () => {
    await waitFor(() => ui.dom.window.document.body.textContent === "Reviewer · Alice|Agent", {
      label: "initial synced display names",
    });
  });
  assert.equal(harness.pageGrantRequests.length, 1);

  // Caret-only presence updates do not trigger new grant requests.
  await act(async () => {
    session.peers.get("peer").at++;
    for (const listener of listeners) listener();
  });
  assert.equal(harness.pageGrantRequests.length, 1);

  // Live rename pushed from Profiles DO updates React UI without re-minting grants.
  await act(async () => {
    await seedUserProfile(harness.fixture, { principal: "alice", displayName: "Alice Live" });
    await harness.fixture.flush();
    await waitFor(() => ui.dom.window.document.body.textContent === "Reviewer · Alice Live|Agent", {
      label: "live rename reflected in React",
    });
  });
  assert.equal(harness.pageGrantRequests.length, 1);

  // Clearing pageId drops profiles immediately.
  await act(async () => ui.root.render(createElement(Page, { pageId: undefined })));
  assert.equal(ui.dom.window.document.body.textContent, "Agent|Agent");
});

test("useSubjectProfiles tears down and resets immediately on readerPrincipal change without leaking stale grants", async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const harnessA = createHarness(t, { reader: "reader-a" });
  await seedUserProfile(harnessA.fixture, { principal: "alice", displayName: "Alice For A" });

  let releaseBGrant;
  const harnessB = createHarness(t, {
    reader: "reader-b",
    onPageGrants: () =>
      new Promise((resolve) => {
        releaseBGrant = () => resolve(null);
      }),
  });
  await seedUserProfile(harnessB.fixture, { principal: "alice", displayName: "Alice For B" });

  const ui = setupDom();
  t.after(() => ui.teardown());

  const authors = [{ principal: "alice" }];
  function View({ reader, harness }) {
    const profiles = useSubjectProfiles("page-reader-switch", reader, authors, {
      fetch: harness.fetch,
      createSocket: harness.createSocket,
      store,
    });
    return createElement("span", null, profiles?.users.alice?.displayName ?? "neutral");
  }

  await act(async () =>
    ui.root.render(createElement(View, { reader: "reader-a", harness: harnessA })),
  );
  await act(async () => {
    await waitFor(() => ui.dom.window.document.body.textContent === "Alice For A", {
      label: "reader-a synced",
    });
  });

  // Switching reader resets immediately to neutral while reader-b's grant is pending.
  await act(async () =>
    ui.root.render(createElement(View, { reader: "reader-b", harness: harnessB })),
  );
  assert.equal(ui.dom.window.document.body.textContent, "neutral");

  // Live update on reader-a's fixture must never leak into reader-b's view.
  await act(async () => {
    await seedUserProfile(harnessA.fixture, { principal: "alice", displayName: "Leaked From A" });
    await harnessA.fixture.flush();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.equal(ui.dom.window.document.body.textContent, "neutral");

  await waitFor(() => typeof releaseBGrant === "function", { label: "reader-b grant in flight" });
  releaseBGrant();
  await act(async () => {
    await waitFor(() => ui.dom.window.document.body.textContent === "Alice For B", {
      label: "reader-b synced",
    });
  });
});

test("useSubjectProfiles keeps existing profiles while admitting new targets and sourceProfileAuthors bounds visible writers", async (t) => {
  const producer = { by: { principal: "p00" } };
  const history = Array.from({ length: 5 }, (_, i) => ({
    by: { principal: `p0${i + 1}` },
  }));
  assert.deepEqual(sourceProfileAuthors(producer, history, false), [producer.by]);
  assert.equal(sourceProfileAuthors(producer, history, true).length, 6);

  const store = makeStore();
  t.after(() => store.close());
  const harness = createHarness(t, { reader: "reader" });
  await seedUserProfile(harness.fixture, { principal: "p1", displayName: "One" });
  await seedUserProfile(harness.fixture, { principal: "p2", displayName: "Two" });

  const ui = setupDom();
  t.after(() => ui.teardown());

  const options = { fetch: harness.fetch, createSocket: harness.createSocket, store };
  function View({ authors }) {
    const loaded = useSubjectProfiles("page-add", "reader", authors, options);
    return createElement(
      "span",
      null,
      `${loaded?.users.p1?.displayName ?? "neutral"}|${loaded?.users.p2?.displayName ?? "neutral"}`,
    );
  }

  await act(async () => ui.root.render(createElement(View, { authors: [{ principal: "p1" }] })));
  await act(async () => {
    await waitFor(() => ui.dom.window.document.body.textContent === "One|neutral", {
      label: "p1 synced",
    });
  });

  await act(async () =>
    ui.root.render(createElement(View, { authors: [{ principal: "p1" }, { principal: "p2" }] })),
  );
  // Existing profile does not flicker while p2 is admitted.
  assert.ok(ui.dom.window.document.body.textContent.startsWith("One|"));
  await act(async () => {
    await waitFor(() => ui.dom.window.document.body.textContent === "One|Two", {
      label: "p2 synced alongside p1",
    });
  });
  assert.equal(harness.pageGrantRequests.length, 2);
  assert.deepEqual(harness.pageGrantRequests[1].body.principals, ["p2"]);
});

test("PageSubjectProfiles mounts cleanly without watchSubjectProfiles on session", async () => {
  const ui = setupDom();
  const reports = [];
  const session = {
    peers: new Map(),
    agentPresence: new Map(),
    agentProgress: new Map(),
    threadActivity: new Map(),
    commentTypingPeers: new Map(),
    actorProfiles: new Map(),
    attestedChanges: new Map(),
    changeIdentities: new Map(),
    watchPresence: () => () => {},
  };
  try {
    await act(async () =>
      ui.root.render(
        createElement(PageSubjectProfiles, {
          pageId: "page-bridge",
          reader: "reader",
          session,
          threads: [],
          onProfiles: (value) => reports.push(value),
        }),
      ),
    );
    assert.ok(reports.length >= 1);
  } finally {
    await ui.teardown();
  }
  assert.equal(reports[reports.length - 1], null);
});

test("subjectTargets extracts unverified registered agent targets without affecting verified actors", () => {
  const result = JSON.parse(
    subjectTargets([
      { principal: "p", driver: "Kilo", agent: { name: "Voice Scribe" } },
      { principal: "p", driver: "Kilo", agent: { name: "voice-scribe" } },
      { principal: "p", driver: "Agent", actor: { id: "abc" }, agent: { name: "Ignored" } },
      { principal: "q", driver: "Browser" },
    ]),
  );
  assert.deepEqual(result, {
    principals: ["p", "q"],
    actors: [{ principal: "p", actorId: "agent:authsu:abc" }],
    agents: [{ principal: "p", agent: "voice-scribe" }],
  });
});

test("liveAccountMenu overlays live user name, cleared avatar, and updated organization names", () => {
  const base = {
    principal: "user:authsu:me",
    displayName: "Stale Name",
    picture: "https://cdn.example/old.png",
    organizations: ["Old Org", "Keep Fallback"],
    organizationRefs: [
      { provider: "authsu", id: "org-1" },
      { provider: "authsu", id: "org-2" },
    ],
  };
  const updated = liveAccountMenu(base, {
    users: {
      "user:authsu:me": { displayName: "Live Name", pictureUrl: null, removed: false },
    },
    agents: {},
    organizations: {
      "org-1": { displayName: "Renamed Org", pictureUrl: null, removed: false },
    },
  });
  assert.equal(updated.displayName, "Live Name");
  assert.equal(updated.picture, undefined);
  assert.deepEqual(updated.organizations, ["Renamed Org", "Keep Fallback"]);

  const orgRemoved = liveAccountMenu(base, {
    users: {},
    agents: {},
    organizations: {
      "org-1": { displayName: "Old Org", pictureUrl: null, removed: true },
      "org-2": { displayName: "Second Live", pictureUrl: null, removed: false },
    },
  });
  assert.deepEqual(orgRemoved.organizations, ["Second Live"]);

  // An empty or null self displayName clears displayName to undefined rather than "Collaborator".
  for (const blank of [null, "", "   "]) {
    const nameless = liveAccountMenu(base, {
      users: {
        "user:authsu:me": { displayName: blank, pictureUrl: null, removed: false },
      },
      agents: {},
    });
    assert.equal(nameless.displayName, undefined, String(blank));
  }

  // Server-filtered account.organizations (shorter than organizationRefs) must not
  // duplicate another org by index when an earlier ref has no live entry, and hidden
  // org IDs or email-shaped names stay excluded on live sync.
  const filtered = liveAccountMenu(
    {
      principal: "user:authsu:me",
      organizations: ["Beta Corp"],
      organizationRefs: [
        { provider: "authsu", id: "org-missing" },
        { provider: "authsu", id: "org-beta" },
        { provider: "authsu", id: "org-opaque" },
        { provider: "authsu", id: "org-personal" },
      ],
    },
    {
      users: {},
      agents: {},
      organizations: {
        "org-beta": { displayName: "Beta Live", pictureUrl: null, removed: false },
        "org-opaque": { displayName: "org-opaque", pictureUrl: null, removed: false },
        "org-personal": { displayName: "me@example.test", pictureUrl: null, removed: false },
      },
    },
  );
  assert.deepEqual(filtered.organizations, ["Beta Live"]);
});

test("resolveProfileBridgeScope never mixes an open Page account with a switched cookie account", () => {
  const orgsA = [{ provider: "authsu", id: "org-a" }];
  const orgsB = [{ provider: "authsu", id: "org-b" }];

  // Normal: same principal on an active open Page.
  assert.deepEqual(
    resolveProfileBridgeScope({
      accountPrincipal: "user:authsu:a",
      menuAccount: { principal: "user:authsu:a", organizationRefs: orgsA },
      sessionPageId: "page-1",
      sessionPrincipal: "user:authsu:a",
      sessionSharingAvailable: true,
    }),
    { reader: "user:authsu:a", pageId: "page-1", organizations: orgsA },
  );

  // Account switch while A's Page stays open paused (menuAccount = B, account/session = A):
  // reader and organizations both belong to B, and A's pageId is cleared.
  assert.deepEqual(
    resolveProfileBridgeScope({
      accountPrincipal: "user:authsu:a",
      menuAccount: { principal: "user:authsu:b", organizationRefs: orgsB },
      sessionPageId: "page-1",
      sessionPrincipal: "user:authsu:a",
      sessionSharingAvailable: false,
    }),
    { reader: "user:authsu:b", pageId: undefined, organizations: orgsB },
  );

  // Even before sharingAvailable flips false, mismatched principals never grant Page access.
  assert.deepEqual(
    resolveProfileBridgeScope({
      accountPrincipal: "user:authsu:a",
      menuAccount: { principal: "user:authsu:b", organizationRefs: orgsB },
      sessionPageId: "page-1",
      sessionPrincipal: "user:authsu:a",
      sessionSharingAvailable: true,
    }),
    { reader: "user:authsu:b", pageId: undefined, organizations: orgsB },
  );

  // Sign-out while A's Page stays open paused (menuAccount = null): unmounts bridge cleanly.
  assert.deepEqual(
    resolveProfileBridgeScope({
      accountPrincipal: "user:authsu:a",
      menuAccount: null,
      sessionPageId: "page-1",
      sessionPrincipal: "user:authsu:a",
      sessionSharingAvailable: false,
    }),
    { reader: null, pageId: undefined, organizations: undefined },
  );
});
