import assert from "node:assert/strict";
import { test } from "node:test";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import {
  authsuBackfillStep,
  handleLocalAuthsuBackfill,
  LOCAL_AUTHSU_BACKFILL_PATH,
  runAuthsuBackfill,
} from "./authsu-backfill.ts";
import { AuthsuProtocolError, AuthsuUnavailable } from "./authsu-http.ts";
import {
  getOrganizationProfiles,
  getUserProfile,
  getVerifiedAgentProfiles,
  initializeProfiles,
} from "./profiles-client.ts";
import { createProfilesFixture } from "./profiles-fixture.mjs";

const ISSUER = "https://auth.example";
const SECRET = "backfill-test-admin-key";
const USER = "019c0000-0000-7000-8000-000000000003";
const USER_2 = "019c0000-0000-7000-8000-000000000002";
const DELETED = "019c0000-0000-7000-8000-000000000001";
const AGENT = "019c0000-0000-7000-8000-00000000a001";
const ORG = "019c0000-0000-7000-8000-00000000b001";
const SANDBOX = "019c0000-0000-7000-8000-00000000b002";

function fixture(
  t,
  pointFetch = async () => {
    throw new Error("unexpected profile fetch");
  },
) {
  const db = sqliteD1(t);
  const profiles = createProfilesFixture(t, {
    installWebSocket: false,
    env: { PAGES_AUTHSU_URL: ISSUER, PAGES_AUTHSU_ADMIN_API_KEY: SECRET },
    fetcher: pointFetch,
  });
  return { db, profiles, env: { ...profiles.env, DB: db.open() } };
}

function checkpoint(env, issuer = ISSUER, namespace = "user:authsu") {
  const row = env.DB.rows(
    "SELECT state, generation FROM pages_authsu_backfill WHERE issuer = ? AND namespace = ?",
    issuer,
    namespace,
  )[0];
  return row && { state: JSON.parse(row.state), generation: row.generation };
}

function lists(t, handler) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(init.headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(url.searchParams.get("limit"), "100");
    requests.push({ path: url.pathname, cursor: url.searchParams.get("cursor") });
    return handler(url, requests.length);
  });
  return requests;
}

async function finish(env) {
  for (let i = 0; i < 30; i++) {
    await runAuthsuBackfill(env);
    if (checkpoint(env)?.state.name === "complete") return;
  }
  assert.fail("backfill did not complete within 30 bounded invocations");
}

test("backfill transitions persist before refreshing or advancing and reject invalid events", () => {
  const page = { subjects: [{ kind: "user", id: USER }], next: USER };
  const listing = { name: "listing", phase: "user", cursor: null };
  const savingPage = { name: "persisting-page", phase: "user", page };
  const refreshing = { name: "refreshing", phase: "user", page };
  const nextListing = { name: "listing", phase: "user", cursor: USER };
  const savingProgress = { name: "persisting-progress", next: nextListing };
  assert.deepEqual(authsuBackfillStep(listing, { type: "listed", page }), savingPage);
  assert.deepEqual(authsuBackfillStep(savingPage, { type: "persisted" }), refreshing);
  assert.deepEqual(authsuBackfillStep(refreshing, { type: "refreshed" }), savingProgress);
  assert.deepEqual(authsuBackfillStep(savingProgress, { type: "persisted" }), nextListing);

  for (const [phase, nextPhase] of [
    ["user", "agent"],
    ["agent", "org"],
    ["org", "inventory"],
    ["inventory", null],
  ]) {
    const current = { name: "refreshing", phase, page: { subjects: [], next: null } };
    const next = nextPhase
      ? { name: "listing", phase: nextPhase, cursor: null }
      : { name: "complete" };
    const pending = { name: "persisting-progress", next };
    assert.deepEqual(authsuBackfillStep(current, { type: "refreshed" }), pending);
    assert.deepEqual(authsuBackfillStep(pending, { type: "persisted" }), next);
  }
  const inventoryCursor = { kind: "agent", after: AGENT };
  assert.deepEqual(
    authsuBackfillStep(
      { name: "refreshing", phase: "inventory", page: { subjects: [], next: inventoryCursor } },
      { type: "refreshed" },
    ),
    {
      name: "persisting-progress",
      next: { name: "listing", phase: "inventory", cursor: inventoryCursor },
    },
  );
  for (const [state, allowed] of [
    [listing, "listed"],
    [savingPage, "persisted"],
    [refreshing, "refreshed"],
    [savingProgress, "persisted"],
    [{ name: "complete" }, null],
  ]) {
    for (const event of [{ type: "listed", page }, { type: "refreshed" }, { type: "persisted" }]) {
      if (event.type !== allowed)
        assert.throws(() => authsuBackfillStep(state, event), /Invalid authsu backfill transition/);
    }
  }
});

test("backfills paginated users, agents and standard organizations, then reconciles inventory once", async (t) => {
  const points = [];
  const { db, env, profiles } = fixture(t, async (input) => {
    const url = new URL(input);
    points.push(url.pathname);
    const id = url.pathname.split("/").at(-1);
    if (id === DELETED)
      return Response.json({ error: { code: "user_not_found" } }, { status: 404 });
    if (id === AGENT) return Response.json({ id, userId: USER, name: "Agent", status: "active" });
    if (id === ORG) return Response.json({ id, kind: "standard", name: "Org", status: "active" });
    return Response.json({ id, name: id === USER ? "First" : "Second", status: "active" });
  });
  await initializeProfiles(env, {
    users: [{ principal: `user:authsu:${DELETED}`, displayName: "Old" }],
  });
  const requests = lists(t, (url) => {
    if (url.pathname === "/api/user") {
      return url.searchParams.has("cursor")
        ? Response.json({ users: [{ id: USER_2 }] })
        : Response.json({ users: [{ id: USER }], next: USER });
    }
    if (url.pathname === "/api/admin/agent") return Response.json({ agents: [{ id: AGENT }] });
    if (url.pathname === "/api/admin/org")
      return Response.json({
        orgs: [
          { id: SANDBOX, kind: "sandbox" },
          { id: ORG, kind: "standard" },
        ],
      });
    throw new Error(`unexpected list ${url}`);
  });

  await runAuthsuBackfill(env);
  assert.equal(checkpoint(env).state.phase, "user");
  assert.equal(checkpoint(env).state.cursor, USER);
  env.DB = db.open();
  await profiles.restart();
  await finish(env);
  assert.deepEqual(requests, [
    { path: "/api/user", cursor: null },
    { path: "/api/user", cursor: USER },
    { path: "/api/admin/agent", cursor: null },
    { path: "/api/admin/org", cursor: null },
  ]);
  assert.equal((await getUserProfile(env, `user:authsu:${USER}`)).displayName, "First");
  assert.equal((await getUserProfile(env, `user:authsu:${USER_2}`)).displayName, "Second");
  const deleted = await getUserProfile(env, `user:authsu:${DELETED}`);
  assert.equal(deleted.removed, true);
  assert.equal(deleted.displayName, "Old");
  const agentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, AGENT);
  assert.equal((await getVerifiedAgentProfiles(env, [agentId]))[0].displayName, "Agent");
  assert.equal(
    (await getOrganizationProfiles(env, IDENTITY_PROVIDER.AUTHSU, [ORG]))[0].displayName,
    "Org",
  );
  assert.equal(
    points.some((path) => path.endsWith(SANDBOX)),
    false,
  );
  assert.ok(
    points.some((path) => path.endsWith(DELETED)),
    "inventory must check subjects absent from upstream lists",
  );
  const before = { requests: requests.length, points: points.length, checkpoint: checkpoint(env) };
  await runAuthsuBackfill(env);
  assert.deepEqual(
    { requests: requests.length, points: points.length, checkpoint: checkpoint(env) },
    before,
  );
});

test("disabled authsu returns without requiring storage or fetching", async (t) => {
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("unexpected fetch");
  });
  await runAuthsuBackfill({});
  await runAuthsuBackfill({ PAGES_AUTHSU_URL: "" });
});

test("a failed refresh leaves its listed page durable and retries it without relisting", async (t) => {
  let fail = true;
  let points = 0;
  const { db, env, profiles } = fixture(t, async () => {
    points++;
    return fail
      ? new Response("unavailable", { status: 503 })
      : Response.json({ id: USER, name: "Recovered", status: "active" });
  });
  const requests = lists(t, () => Response.json({ users: [{ id: USER }] }));
  await assert.rejects(runAuthsuBackfill(env));
  assert.equal(checkpoint(env).state.name, "refreshing");
  assert.deepEqual(checkpoint(env).state.page.subjects, [{ kind: "user", id: USER }]);
  assert.equal(requests.length, 1);
  env.DB = db.open();
  await profiles.restart();
  fail = false;
  await runAuthsuBackfill(env);
  assert.equal(requests.length, 1);
  assert.equal(points, 2);
  assert.equal((await getUserProfile(env, `user:authsu:${USER}`)).displayName, "Recovered");
  assert.equal(checkpoint(env).state.phase, "agent");
});

test("completion is scoped by namespace and rejects a different issuer", async (t) => {
  const { env } = fixture(t);
  const requests = lists(t, (url) =>
    Response.json(
      url.pathname === "/api/user"
        ? { users: [] }
        : url.pathname === "/api/admin/agent"
          ? { agents: [] }
          : { orgs: [] },
    ),
  );
  await finish(env);
  const otherIssuer = { ...env, PAGES_AUTHSU_URL: "https://other.auth.example" };
  const otherNamespace = { ...env, PAGES_AUTHSU_PRINCIPAL_NAMESPACE: "user:other" };
  await assert.rejects(runAuthsuBackfill(otherIssuer), /issuer differs/);
  await runAuthsuBackfill(otherNamespace);
  assert.equal(checkpoint(env).state.name, "complete");
  assert.equal(checkpoint(env, otherIssuer.PAGES_AUTHSU_URL), undefined);
  assert.equal(checkpoint(env, ISSUER, "user:other").state.phase, "agent");
  assert.equal(requests.length, 4);
});

test("a stale overlapping listing loses the D1 fence and cannot refresh or overwrite newer progress", async (t) => {
  let release;
  let started;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  let points = 0;
  const { env } = fixture(t, async () => {
    points++;
    return Response.json({ id: USER, name: "Fresh", status: "active" });
  });
  lists(t, async (_url, count) => {
    if (count === 1) {
      started();
      await gate;
    }
    return Response.json({ users: [{ id: USER }] });
  });
  const stale = runAuthsuBackfill(env);
  await entered;
  try {
    await runAuthsuBackfill(env);
    const afterWinner = checkpoint(env);
    assert.equal(afterWinner.state.phase, "agent");
    assert.equal(points, 1);
    release();
    await stale;
    assert.deepEqual(checkpoint(env), afterWinner);
    assert.equal(points, 1);
  } finally {
    release();
    await stale;
  }
});

test("invalid list responses and transient failures never advance the checkpoint", async (t) => {
  const { env } = fixture(t);
  let reply;
  lists(t, () => reply());
  const badBodies = [
    {},
    { users: null },
    { users: [{ id: "not-a-uuid" }] },
    { users: [{ id: USER_2 }, { id: USER }] },
    { users: [{ id: USER }], next: USER_2 },
    { users: Array.from({ length: 101 }, () => ({ id: USER })) },
  ];
  for (const body of badBodies) {
    reply = () => Response.json(body);
    await assert.rejects(runAuthsuBackfill(env), AuthsuProtocolError);
    assert.deepEqual(checkpoint(env).state, { name: "listing", phase: "user", cursor: null });
    assert.equal(checkpoint(env).generation, 0);
  }
  reply = () => new Response("bad json");
  await assert.rejects(runAuthsuBackfill(env), AuthsuProtocolError);
  reply = () => new Response("unavailable", { status: 503 });
  await assert.rejects(runAuthsuBackfill(env), AuthsuUnavailable);
  assert.equal(checkpoint(env).generation, 0);
  reply = () => Response.json({ users: [] });
  await runAuthsuBackfill(env);
  assert.equal(checkpoint(env).state.phase, "agent");
});

test("an empty upstream page cannot repeat its cursor", async (t) => {
  const { env } = fixture(t, async () => Response.json({ id: USER, status: "active" }));
  lists(t, (url) =>
    url.searchParams.has("cursor")
      ? Response.json({ users: [], next: USER })
      : Response.json({ users: [{ id: USER }], next: USER }),
  );
  await runAuthsuBackfill(env);
  const before = checkpoint(env);
  await assert.rejects(runAuthsuBackfill(env), AuthsuProtocolError);
  assert.deepEqual(checkpoint(env), before);
});

test("inventory reconciliation resumes across more than one bounded page", async (t) => {
  const checked = [];
  const { env } = fixture(t, async (input) => {
    checked.push(new URL(input).pathname.split("/").at(-1));
    return Response.json({ error: { code: "user_not_found" } }, { status: 404 });
  });
  const ids = Array.from(
    { length: 102 },
    (_, i) => `019c0000-0000-7000-8000-${(i + 1).toString(16).padStart(12, "0")}`,
  );
  await initializeProfiles(env, {
    users: ids.map((id) => ({ principal: `user:authsu:${id}`, displayName: id })),
  });
  lists(t, (url) =>
    Response.json(
      url.pathname === "/api/user"
        ? { users: [] }
        : url.pathname === "/api/admin/agent"
          ? { agents: [] }
          : { orgs: [] },
    ),
  );
  await finish(env);
  assert.deepEqual(checked.sort(), ids);
  for (const id of ids) {
    const profile = await getUserProfile(env, `user:authsu:${id}`);
    assert.equal(profile.removed, true);
    assert.equal(profile.displayName, id);
  }
});

test("handleLocalAuthsuBackfill is loopback-only and gated by NOTEBOOK_CLOUD_LOCAL_OIDC", async (t) => {
  const { env } = fixture(t);
  const localEnv = { ...env, NOTEBOOK_CLOUD_LOCAL_OIDC: "true" };
  const url = `http://localhost:9894${LOCAL_AUTHSU_BACKFILL_PATH}`;

  assert.equal(await handleLocalAuthsuBackfill(new Request(url, { method: "POST" }), env), null);
  assert.equal(
    await handleLocalAuthsuBackfill(
      new Request(`https://app.susu.dev${LOCAL_AUTHSU_BACKFILL_PATH}`, { method: "POST" }),
      localEnv,
    ),
    null,
  );
  assert.equal(
    await handleLocalAuthsuBackfill(
      new Request("http://localhost:9894/health", { method: "POST" }),
      localEnv,
    ),
    null,
  );

  const methodNotAllowed = await handleLocalAuthsuBackfill(
    new Request(url, { method: "GET" }),
    localEnv,
  );
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get("allow"), "POST");

  const crossOrigin = await handleLocalAuthsuBackfill(
    new Request(url, { method: "POST", headers: { Origin: "https://evil.example" } }),
    localEnv,
  );
  assert.equal(crossOrigin.status, 403);
});

test("handleLocalAuthsuBackfill reports missing authsu URL or admin key cleanly", async (t) => {
  const { env } = fixture(t);
  const url = `http://localhost:9894${LOCAL_AUTHSU_BACKFILL_PATH}`;

  const unconfigured = await handleLocalAuthsuBackfill(new Request(url, { method: "POST" }), {
    ...env,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    PAGES_AUTHSU_URL: undefined,
  });
  assert.equal(unconfigured.status, 400);
  assert.equal((await unconfigured.json()).error, "authsu_not_configured");

  const missingKey = await handleLocalAuthsuBackfill(new Request(url, { method: "POST" }), {
    ...env,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    PAGES_AUTHSU_ADMIN_API_KEY: undefined,
  });
  assert.equal(missingKey.status, 400);
  assert.equal((await missingKey.json()).error, "authsu_misconfigured");
});

test("handleLocalAuthsuBackfill runs bounded passes to completion", async (t) => {
  const { env } = fixture(t, async (input) => {
    const id = new URL(input).pathname.split("/").at(-1);
    return Response.json({ id, name: `Name ${id}`, status: "active" });
  });
  lists(t, (url) => {
    if (url.pathname === "/api/user") {
      return url.searchParams.get("cursor")
        ? Response.json({ users: [{ id: USER_2 }] })
        : Response.json({ users: [{ id: USER }], next: USER });
    }
    if (url.pathname === "/api/admin/agent") return Response.json({ agents: [] });
    return Response.json({ orgs: [] });
  });
  const response = await handleLocalAuthsuBackfill(
    new Request(`http://127.0.0.1:9894${LOCAL_AUTHSU_BACKFILL_PATH}`, { method: "POST" }),
    { ...env, NOTEBOOK_CLOUD_LOCAL_OIDC: "true" },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, {
    ok: true,
    status: "complete",
    passes: 7,
    refreshed: 4,
    phase: "inventory",
  });
  assert.equal((await getUserProfile(env, `user:authsu:${USER}`)).displayName, `Name ${USER}`);
  assert.equal((await getUserProfile(env, `user:authsu:${USER_2}`)).displayName, `Name ${USER_2}`);

  const again = await handleLocalAuthsuBackfill(
    new Request(`http://localhost:9894${LOCAL_AUTHSU_BACKFILL_PATH}`, { method: "POST" }),
    { ...env, NOTEBOOK_CLOUD_LOCAL_OIDC: "true" },
  );
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), {
    ok: true,
    status: "complete",
    passes: 1,
    refreshed: 0,
  });
});
