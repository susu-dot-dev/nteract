import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { IDENTITY_PROVIDER } from "../identity-provider-id.ts";
import { actorPairKey, formatAgentId } from "../model/agent-id.ts";
import { agentProfileKey, userProfileKey } from "../model/profile-subject.ts";
import { agentPictureKey } from "../shared/agent-avatars.ts";
import { DEFAULT_PROFILE_SHARD, signProfileGrant } from "../worker/profile-grants.ts";
import { openProfilesSync, upsertProfiles } from "../worker/profiles-client.ts";
import {
  createProfilesFixture,
  seedUserProfile,
  seedVerifiedAgentProfile,
} from "../worker/profiles-fixture.mjs";
import { SubjectProfilesBridge } from "./comment-author-pictures.ts";
import { inboxProfileAuthors, mergeInboxProfiles } from "./comment-inbox.ts";
import { LocalStore } from "./local-store.ts";
import { readCachedProfileRecord } from "./profile-local-cache.ts";
import { PROFILE_GRANT_BATCH, ProfileSyncClient } from "./profile-sync-client.ts";

const SESSION_SECRET = "inbox-profile-sync-test-secret-0123456789abcdef";
const READER = "user:authsu:019c0000-0000-7000-8000-000000000001";
const ALICE = "user:authsu:019c0000-0000-7000-8000-000000000002";
const CAROL = "user:authsu:019c0000-0000-7000-8000-000000000003";
const ALICE_AGENT_ID = formatAgentId(
  IDENTITY_PROVIDER.AUTHSU,
  "019c0000-0000-7000-8000-00000000a001",
);
const AVATAR_PATH = "/api/agent-avatars/av_1234567890123456789012";

let dbSeq = 0;
const makeStore = () => new LocalStore({ database: `inbox-profile-sync-test-${++dbSeq}` });

async function waitFor(predicate, label = "condition", timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    if (globalThis.IS_REACT_ACT_ENVIRONMENT) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    } else {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${typeof label === "function" ? label() : label}`);
}

function createHarness(
  t,
  { reader = READER, admit = ({ principals, actors }) => ({ principals, actors }) } = {},
) {
  const fixture = createProfilesFixture(t, {
    env: { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
  });
  const grantRequests = [];
  const sentFrames = [];
  let socketCount = 0;

  const mockFetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const pathname = url.startsWith("http") ? new URL(url).pathname : url;
    if (
      pathname === "/api/inbox/profile-grants" ||
      /^\/api\/pages\/[^/]+\/profile-grants$/.test(pathname)
    ) {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      grantRequests.push({ pathname, body });
      const { principals = [], actors = [] } = admit(body);
      const users = {};
      for (const p of principals) users[p] = await userProfileKey(p);
      const agentPairs = {};
      for (const a of actors) {
        agentPairs[actorPairKey(a.principal, a.actorId)] = await agentProfileKey(a.actorId);
      }
      const docs = [...new Set([...Object.values(users), ...Object.values(agentPairs)])];
      let grant = null;
      let exp = null;
      if (docs.length > 0) {
        const signed = await signProfileGrant(fixture.env, {
          reader,
          pageId: pathname === "/api/inbox/profile-grants" ? "inbox" : "page-1",
          shard: DEFAULT_PROFILE_SHARD,
          docs,
        });
        grant = signed.token;
        exp = signed.exp;
      }
      const admittedSet = new Set(principals);
      const admittedPairSet = new Set(actors.map((a) => actorPairKey(a.principal, a.actorId)));
      return Response.json({
        shard: DEFAULT_PROFILE_SHARD,
        grant,
        exp,
        keys: { users, agentPairs },
        readerPrincipal: reader,
        admittedActors: actors,
        notAdmitted: {
          principals: (body.principals ?? []).filter((p) => !admittedSet.has(p)),
          actors: (body.actors ?? []).filter(
            (a) => !admittedPairSet.has(actorPairKey(a.principal, a.actorId)),
          ),
        },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const createSocket = () => {
    socketCount++;
    const pair = new WebSocketPair();
    const clientWs = pair[0];
    const pendingToDo = [];
    let doClient = null;
    pair[1].addEventListener("message", (event) => {
      try {
        sentFrames.push(JSON.parse(String(event.data)));
      } catch {
        /* ignore */
      }
      if (doClient) doClient.send(event.data);
      else pendingToDo.push(event.data);
    });
    pair[1].addEventListener("close", (event) => doClient?.close(event.code, event.reason));

    void openProfilesSync(fixture.env, { principal: reader }).then((response) => {
      doClient = response.webSocket;
      doClient.addEventListener("message", (event) => pair[1].send(event.data));
      doClient.addEventListener("close", (event) => pair[1].close(event.code, event.reason));
      for (const msg of pendingToDo.splice(0)) doClient.send(msg);
    });
    return clientWs;
  };

  return {
    fixture,
    fetch: mockFetch,
    createSocket,
    grantRequests,
    sentFrames,
    get socketCount() {
      return socketCount;
    },
  };
}

let cachedInboxComponent = null;
async function loadInboxComponent() {
  if (cachedInboxComponent) return cachedInboxComponent;
  const bundle = await build({
    stdin: {
      contents: 'export { Inbox } from "./Inbox.tsx";',
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
      loader: "js",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    tsconfig: fileURLToPath(new URL("../tsconfig.runtime.json", import.meta.url)),
    loader: { ".css": "empty" },
    plugins: [
      {
        name: "inbox-test-externals",
        setup(b) {
          b.onResolve({ filter: /^[^./]/ }, ({ path, resolveDir }) => {
            if (
              path.startsWith("@/") ||
              path.startsWith("@radix-ui/") ||
              path === "class-variance-authority" ||
              path === "clsx" ||
              path === "tailwind-merge"
            )
              return;
            return {
              path: pathToFileURL(
                createRequire(
                  resolveDir ? pathToFileURL(resolveDir + "/package.json") : import.meta.url,
                ).resolve(path),
              ).href,
              external: true,
            };
          });
        },
      },
    ],
  });
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
  );
  cachedInboxComponent = mod.Inbox;
  return cachedInboxComponent;
}

function setupDom() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost/inbox" });
  const saved = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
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

test("inboxProfileAuthors and mergeInboxProfiles overlay live updates while preserving agentAvatars and agentPairs", () => {
  const rows = [
    {
      page_id: "page-1",
      title: "Spec",
      source: "owned",
      page_truncated: false,
      thread_id: "t-1",
      status: "open",
      quote: "",
      opening: "Opening",
      message_count: 2,
      participating: true,
      actors: [
        { principal: ALICE, displayName: "Alice", driver: "Browser" },
        { principal: CAROL, displayName: "Carol", driver: "Claude", agent: { name: "Claude" } },
      ],
      last: {
        message_id: "m-2",
        created_at: "2026-12-24T12:00:00.000Z",
        author: {
          principal: ALICE,
          displayName: "Alice",
          driver: "Agent",
          actor: { id: ALICE_AGENT_ID },
        },
        preview: "Reply",
      },
      activity_seq: 1,
      unread: true,
    },
  ];

  const authors = inboxProfileAuthors(rows);
  assert.equal(authors.length, 3);
  assert.deepEqual(
    authors.map((a) => [a.principal, a.actor?.id ?? null]),
    [
      [ALICE, null],
      [CAROL, null],
      [ALICE, ALICE_AGENT_ID],
    ],
  );

  const pairKey = actorPairKey(ALICE, ALICE_AGENT_ID);
  const avatarKey = agentPictureKey(CAROL, "claude");
  const base = {
    users: {
      [ALICE]: { displayName: "Alice Static", pictureUrl: null, removed: false },
      [CAROL]: { displayName: "Carol Static", pictureUrl: null, removed: false },
    },
    agents: {
      [ALICE_AGENT_ID]: { displayName: "Bot Static", pictureUrl: null, removed: false },
    },
    agentPairs: {
      [pairKey]: { displayName: "Bot Static", pictureUrl: null, removed: false },
    },
    agentAvatars: {
      [avatarKey]: AVATAR_PATH,
    },
  };

  // Overlay live updates for Alice and her agent; Carol's static profile and D1 avatar stay intact.
  const merged = mergeInboxProfiles(base, {
    users: {
      [ALICE]: {
        displayName: "Alice Live",
        pictureUrl: "https://example.test/a.png",
        removed: false,
      },
      [READER]: { displayName: "Self Live", pictureUrl: null, removed: false },
    },
    agents: {
      [ALICE_AGENT_ID]: { displayName: "Bot Live", pictureUrl: "sprite:fox", removed: false },
    },
    agentPairs: {
      [pairKey]: { displayName: "Bot Live", pictureUrl: "sprite:fox", removed: false },
    },
  });

  assert.equal(merged.users[ALICE].displayName, "Alice Live");
  assert.equal(merged.users[CAROL].displayName, "Carol Static");
  assert.equal(merged.users[READER].displayName, "Self Live");
  assert.equal(merged.agentPairs[pairKey].displayName, "Bot Live");
  assert.equal(merged.agentAvatars[avatarKey], AVATAR_PATH);

  // Empty live agentPairs must not shadow static agents when base has no agentPairs.
  const legacyBase = {
    users: {},
    agents: { [ALICE_AGENT_ID]: { displayName: "Legacy Bot", pictureUrl: null, removed: false } },
  };
  const mergedLegacy = mergeInboxProfiles(legacyBase, {
    users: {},
    agents: {},
    agentPairs: Object.create(null),
  });
  assert.equal(mergedLegacy.agentPairs, undefined);
  assert.equal(mergedLegacy.agents[ALICE_AGENT_ID].displayName, "Legacy Bot");
});

test("ProfileSyncClient inbox scope batches grants, caches in IndexedDB, reuses the WS across navigation, and unsubscribes on leave", async (t) => {
  const harness = createHarness(t);
  await seedUserProfile(harness.fixture, { principal: READER, displayName: "Reader Self" });
  await seedUserProfile(harness.fixture, { principal: ALICE, displayName: "Alice Initial" });
  await seedVerifiedAgentProfile(harness.fixture, {
    agentId: ALICE_AGENT_ID,
    ownerPrincipal: ALICE,
    displayName: "Alice Bot Initial",
  });

  const store = makeStore();
  t.after(() => store.close());

  const client = new ProfileSyncClient({
    readerPrincipal: READER,
    includeSelf: true,
    fetch: harness.fetch,
    createSocket: harness.createSocket,
    store,
  });
  t.after(() => client.stop());

  // 1. Start on Home (scope = null): opens ONE WebSocket with self auto subscription.
  client.start();
  await waitFor(() => client.snapshot.users[READER]?.displayName === "Reader Self", "self sync");
  assert.equal(harness.socketCount, 1);
  assert.equal(harness.grantRequests.length, 0);

  // 2. Navigate to /inbox with > PROFILE_GRANT_BATCH principals to verify batching.
  client.setScope({ kind: "inbox" });
  const extraUsers = Array.from(
    { length: PROFILE_GRANT_BATCH + 2 },
    (_, i) => `user:authsu:batch-${i}`,
  );
  client.setTargets({
    principals: [ALICE, ...extraUsers],
    actors: [{ principal: ALICE, actorId: ALICE_AGENT_ID }],
  });

  await waitFor(
    () =>
      client.snapshot.users[ALICE]?.displayName === "Alice Initial" &&
      client.snapshot.agentPairs?.[actorPairKey(ALICE, ALICE_AGENT_ID)]?.displayName ===
        "Alice Bot Initial",
    "inbox grant sync",
  );

  // Confirm batching hit POST /api/inbox/profile-grants twice without opening a second socket.
  const inboxGrants = harness.grantRequests.filter(
    (r) => r.pathname === "/api/inbox/profile-grants",
  );
  assert.equal(inboxGrants.length, 2);
  assert.equal(inboxGrants[0].body.principals.length, PROFILE_GRANT_BATCH);
  assert.equal(inboxGrants[1].body.principals.length, 3);
  assert.equal(harness.socketCount, 1);

  // Confirm IndexedDB profile_cache persisted Alice's record.
  const aliceKey = await userProfileKey(ALICE);
  const cachedAlice = await waitFor(
    () => readCachedProfileRecord(store, READER, aliceKey),
    "cached inbox user",
  );
  assert.equal(cachedAlice.displayName, "Alice Initial");

  // 3. Push live update while on /inbox.
  await upsertProfiles(harness.fixture.env, {
    users: [{ principal: ALICE, displayName: "Alice Updated Live" }],
  });
  await waitFor(
    () => client.snapshot.users[ALICE]?.displayName === "Alice Updated Live",
    "live inbox update",
  );

  // 4. Leave /inbox -> Home (scope = null): inbox keys unsubscribed, self stays live, same WS!
  const prevFrames = harness.sentFrames.length;
  client.setScope(null);
  assert.equal(client.snapshot.users[ALICE], undefined);
  assert.equal(client.snapshot.users[READER]?.displayName, "Reader Self");
  assert.equal(harness.socketCount, 1);

  const unsubFrame = harness.sentFrames
    .slice(prevFrames)
    .find((f) => f.type === "unsubscribe" && f.keys.includes(aliceKey));
  assert.ok(unsubFrame, "expected unsubscribe frame for Alice when leaving /inbox");

  // Self live updates continue arriving on the same WebSocket after leaving /inbox.
  await upsertProfiles(harness.fixture.env, {
    users: [{ principal: READER, displayName: "Reader Renamed" }],
  });
  await waitFor(
    () => client.snapshot.users[READER]?.displayName === "Reader Renamed",
    "self live update after leaving inbox",
  );
  assert.equal(harness.socketCount, 1);
});

test("Inbox component renders live profile updates while preserving D1 agentAvatars and releases scope on unmount", async (t) => {
  const Inbox = await loadInboxComponent();
  const dom = setupDom();
  t.after(() => dom.teardown());

  const harness = createHarness(t);
  await seedUserProfile(harness.fixture, { principal: READER, displayName: "Reader Self" });
  await seedUserProfile(harness.fixture, {
    principal: ALICE,
    displayName: "Alice Initial",
    pictureUrl: "https://example.test/alice-v1.png",
  });
  await seedVerifiedAgentProfile(harness.fixture, {
    agentId: ALICE_AGENT_ID,
    ownerPrincipal: ALICE,
    displayName: "Alice Bot v1",
  });

  const store = makeStore();
  t.after(() => store.close());

  const claudeKey = agentPictureKey(CAROL, "claude");
  const pairKey = actorPairKey(ALICE, ALICE_AGENT_ID);
  const tool = async (operation) => {
    if (operation === "list_comment_inbox") {
      return {
        principal: READER,
        cursor: 2,
        next_before: null,
        partial: false,
        unread: { total: 2, shared: 1, waiting: 2, pages: {} },
        profiles: {
          users: {
            [ALICE]: { displayName: "Alice Static", pictureUrl: null, removed: false },
            [CAROL]: { displayName: "Carol Static", pictureUrl: null, removed: false },
          },
          agents: {
            [ALICE_AGENT_ID]: { displayName: "Alice Bot Static", pictureUrl: null, removed: false },
          },
          agentPairs: {
            [pairKey]: { displayName: "Alice Bot Static", pictureUrl: null, removed: false },
          },
          agentAvatars: {
            [claudeKey]: AVATAR_PATH,
          },
        },
        threads: [
          {
            page_id: "11111111-1111-4111-8111-111111111111",
            title: "Design Doc",
            source: "shared",
            page_truncated: false,
            thread_id: "t-alice-human",
            status: "open",
            quote: "",
            opening: "Human message from Alice",
            message_count: 1,
            participating: true,
            actors: [
              {
                principal: ALICE,
                displayName: "Alice Fallback",
                driver: "Browser",
              },
            ],
            last: {
              message_id: "m-0",
              created_at: "2026-12-24T12:05:00.000Z",
              author: {
                principal: ALICE,
                displayName: "Alice Fallback",
                driver: "Browser",
              },
              preview: "Human message from Alice",
            },
            activity_seq: 3,
            unread: true,
          },
          {
            page_id: "11111111-1111-4111-8111-111111111111",
            title: "Design Doc",
            source: "shared",
            page_truncated: false,
            thread_id: "t-alice",
            status: "open",
            quote: "",
            opening: "Check this section",
            message_count: 1,
            participating: true,
            actors: [
              {
                principal: ALICE,
                displayName: "Alice Fallback",
                driver: "Agent",
                actor: { id: ALICE_AGENT_ID },
              },
            ],
            last: {
              message_id: "m-1",
              created_at: "2026-12-24T12:00:00.000Z",
              author: {
                principal: ALICE,
                displayName: "Alice Fallback",
                driver: "Agent",
                actor: { id: ALICE_AGENT_ID },
              },
              preview: "Check this section",
            },
            activity_seq: 2,
            unread: true,
          },
          {
            page_id: "22222222-2222-4222-8222-222222222222",
            title: "Notes",
            source: "owned",
            page_truncated: false,
            thread_id: "t-carol",
            status: "open",
            quote: "",
            opening: "Unverified agent reply",
            message_count: 1,
            participating: true,
            actors: [
              {
                principal: CAROL,
                displayName: "Carol Fallback",
                driver: "Claude",
                agent: { name: "Claude" },
              },
            ],
            last: {
              message_id: "m-2",
              created_at: "2026-12-24T11:00:00.000Z",
              author: {
                principal: CAROL,
                displayName: "Carol Fallback",
                driver: "Claude",
                agent: { name: "Claude" },
              },
              preview: "Unverified agent reply",
            },
            activity_seq: 1,
            unread: true,
          },
        ],
      };
    }
    throw new Error(`Unexpected tool ${operation}`);
  };

  let setShowInbox;
  let latestProfilesState = null;

  function TestShell() {
    const [showInbox, updateShowInbox] = useState(true);
    setShowInbox = updateShowInbox;
    const [inboxAuthors, setInboxAuthors] = useState([]);
    const [bridgeState, setBridgeState] = useState(null);
    const onProfiles = useCallback((next) => {
      latestProfilesState = next;
      setBridgeState(next);
    }, []);
    const liveInboxProfiles =
      showInbox && bridgeState?.scope?.kind === "inbox" ? bridgeState.profiles : null;

    return createElement(
      "div",
      null,
      showInbox
        ? createElement(Inbox, {
            tool,
            principal: READER,
            view: "waiting",
            liveProfiles: liveInboxProfiles,
            onProfileAuthors: setInboxAuthors,
            onNavigate: () => {},
            onViewChange: () => {},
            onOpen: () => {},
            onError: () => {},
          })
        : createElement("p", { id: "home-marker" }, "Home"),
      createElement(SubjectProfilesBridge, {
        inbox: showInbox,
        reader: READER,
        session: null,
        threads: [],
        inboxAuthors: showInbox ? inboxAuthors : undefined,
        options: {
          fetch: harness.fetch,
          createSocket: harness.createSocket,
          store,
        },
        onProfiles,
      }),
    );
  }

  await act(async () => {
    dom.root.render(createElement(TestShell));
  });

  // Wait for live inbox snapshot to overlay Alice + Alice Bot v1.
  await waitFor(
    () => {
      const text = dom.dom.window.document.body.textContent ?? "";
      return text.includes("Alice Bot v1") && text.includes("Alice Initial");
    },
    () =>
      `initial live inbox profiles in DOM (text=${JSON.stringify(dom.dom.window.document.body.textContent)}, grants=${harness.grantRequests.length}, bridge=${JSON.stringify(latestProfilesState)})`,
  );

  // Unverified D1 agent avatar is preserved alongside live synced profiles!
  const avatarImgs = [...dom.dom.window.document.querySelectorAll("img")].map((img) =>
    img.getAttribute("src"),
  );
  assert.ok(
    avatarImgs.includes(AVATAR_PATH),
    `expected ${AVATAR_PATH} in ${JSON.stringify(avatarImgs)}`,
  );

  // Push live updates for both Alice and Alice's verified agent while viewing /inbox.
  await upsertProfiles(harness.fixture.env, {
    users: [{ principal: ALICE, displayName: "Alice Renamed Live" }],
    agents: [
      {
        agentId: ALICE_AGENT_ID,
        ownerPrincipal: ALICE,
        displayName: "Alice Bot v2",
      },
    ],
  });

  await waitFor(() => {
    const text = dom.dom.window.document.body.textContent ?? "";
    return text.includes("Alice Bot v2") && text.includes("Alice Renamed Live");
  }, "live inbox profile update in DOM");

  // D1 agentAvatar is STILL preserved after live updates arrive.
  const avatarImgsAfter = [...dom.dom.window.document.querySelectorAll("img")].map((img) =>
    img.getAttribute("src"),
  );
  assert.ok(avatarImgsAfter.includes(AVATAR_PATH));

  // Leave /inbox -> unmount Inbox and switch SubjectProfilesBridge out of inbox mode.
  const aliceKey = await userProfileKey(ALICE);
  const framesBeforeLeave = harness.sentFrames.length;
  await act(async () => {
    setShowInbox(false);
  });

  await waitFor(
    () =>
      harness.sentFrames
        .slice(framesBeforeLeave)
        .some((f) => f.type === "unsubscribe" && f.keys.includes(aliceKey)),
    "unsubscribe frame on leaving /inbox",
  );
  assert.equal(harness.socketCount, 1);
  assert.equal(latestProfilesState?.scope, null);
  assert.equal(latestProfilesState?.profiles.users[ALICE], undefined);
  assert.equal(latestProfilesState?.profiles.users[READER]?.displayName, "Reader Self");
});
