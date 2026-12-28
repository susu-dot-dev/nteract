import assert from "node:assert/strict";
import { test } from "node:test";
import { formatAgentId } from "../model/agent-id.ts";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import {
  createProfilesFixture,
  seedOrganizationProfile,
  seedUserProfile,
  seedVerifiedAgentProfile,
} from "./profiles-fixture.mjs";
import {
  enrichAccessProfiles,
  PROFILE_READ_TIMEOUT_MS,
  resolveProfileDisplays,
  tryReadProfiles,
  tryReadUserProfile,
  withProfileRead,
} from "./profile-display.ts";

test("a stalled profile read is bounded", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = withProfileRead(new Promise(() => {}));
  const rejected = assert.rejects(result, /Profile read timed out/);
  t.mock.timers.tick(PROFILE_READ_TIMEOUT_MS);
  await rejected;
});

test("profile resolver batches already-admitted keys, including historical agents", async (t) => {
  const f = createProfilesFixture(t, { installWebSocket: false });
  const actorId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "agent-1");
  await seedUserProfile(f, { principal: "person", displayName: "Current", removed: true });
  await seedVerifiedAgentProfile(f, {
    agentId: actorId,
    ownerPrincipal: "person",
    displayName: "Agent",
    pictureUrl: "https://example.test/a",
  });
  const fetchSpy = t.mock.method(f.profiles, "fetch");
  const sqlSpy = t.mock.method(f.storage.sql, "exec");
  const many = Array.from({ length: 205 }, (_, i) => `missing-${i}`);
  const profiles = await resolveProfileDisplays(f.env, {
    principals: ["person", ...many],
    agentIds: [actorId],
  });
  assert.deepEqual(profiles, {
    users: { person: { displayName: "Current", pictureUrl: null, removed: true } },
    agents: {
      [actorId]: { displayName: "Agent", pictureUrl: "https://example.test/a", removed: false },
    },
  });
  assert.equal(fetchSpy.mock.callCount(), 1, "one batch RPC to Profiles DO");
  assert.equal(sqlSpy.mock.callCount(), 4, "three user batches and one agent batch");
  const admitted = await resolveProfileDisplays(f.env, {
    principals: [],
    agentIds: [actorId],
  });
  assert.deepEqual(admitted.agents[actorId], {
    displayName: "Agent",
    pictureUrl: "https://example.test/a",
    removed: false,
  });
  assert.deepEqual(await resolveProfileDisplays(f.env, { principals: [], agentIds: [] }), {
    users: {},
    agents: {},
  });
  assert.deepEqual(
    await resolveProfileDisplays(undefined, { principals: ["person"], agentIds: [] }),
    { users: {}, agents: {} },
  );
});

test("sharing responses replace snapshots without disclosing unrequested profiles", async (t) => {
  const f = createProfilesFixture(t, { installWebSocket: false });
  await seedUserProfile(f, {
    principal: "owner",
    displayName: "New owner",
    pictureUrl: "https://example.test/owner",
  });
  await seedUserProfile(f, {
    principal: "bare",
    displayName: "Private",
    pictureUrl: "https://example.test/private",
  });
  await seedOrganizationProfile(f, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: "org",
    displayName: "Current org",
  });
  await seedOrganizationProfile(f, {
    provider: IDENTITY_PROVIDER.KILO,
    organizationId: "org",
    displayName: "Wrong provider",
  });
  const response = await enrichAccessProfiles(
    { PROFILES: f.namespace, PAGES_AUTHSU_URL: "https://auth.example" },
    Response.json({
      owner: { principal: "owner", displayName: "Old owner", imageUrl: "https://old.invalid" },
      members: [
        {
          principal: "member",
          role: "viewer",
          displayName: "Old member",
          email: "private@example.test",
        },
        { principal: "bare", role: "viewer" },
      ],
      invites: [{ email: "invited@example.test" }],
      organizationOptions: [{ id: "org", name: "Old org" }],
      organizationAccess: { id: "org", name: "Old org", role: "viewer" },
      projectOrganizationAccess: { id: "org", name: "Your organization", role: "editor" },
      inheritedFrom: [
        {
          page_id: "parent-1",
          title: "Parent",
          members: 1,
          invites: 0,
          domainView: null,
          organizationAccess: { id: "org", name: "Organization", role: "viewer" },
        },
        {
          page_id: "parent-2",
          title: "Missing Org Parent",
          members: 0,
          invites: 0,
          domainView: null,
          organizationAccess: { id: "missing-org", name: "Stale Name", role: "editor" },
        },
        {
          page_id: "parent-3",
          title: "No Org Parent",
          members: 2,
          invites: 0,
          domainView: null,
          organizationAccess: null,
        },
      ],
    }),
  );
  const body = await response.json();
  assert.deepEqual(body.owner, {
    principal: "owner",
    displayName: "New owner",
    imageUrl: "https://example.test/owner",
  });
  assert.deepEqual(body.members, [
    { principal: "member", role: "viewer", displayName: null, email: "private@example.test" },
    { principal: "bare", role: "viewer", displayName: null },
  ]);
  assert.deepEqual(body.invites, [{ email: "invited@example.test" }]);
  assert.equal(body.organizationOptions[0].name, "Current org");
  assert.equal(body.organizationAccess.name, "Current org");
  assert.equal(body.projectOrganizationAccess.name, "Current org");
  assert.equal(body.inheritedFrom[0].organizationAccess.name, "Current org");
  assert.equal(body.inheritedFrom[1].organizationAccess.name, "Organization");
  assert.equal(body.inheritedFrom[2].organizationAccess, null);
});

test("missing storage does not return stale sharing labels", async () => {
  const response = await enrichAccessProfiles(
    {},
    Response.json({ owner: { principal: "owner", displayName: "Old" } }),
  );
  assert.deepEqual(await response.json(), { owner: { principal: "owner", displayName: null } });
});

test("best-effort profile reads short-circuit when unbound or empty and degrade on errors", async (t) => {
  const f = createProfilesFixture(t, { installWebSocket: false });
  await seedUserProfile(f, { principal: "person", displayName: "Ada" });
  const fetchSpy = t.mock.method(f.profiles, "fetch");

  assert.equal(await tryReadUserProfile(undefined, "person"), null);
  assert.equal(await tryReadUserProfile(f.env, ""), null);
  const empty = await tryReadProfiles(f.env, {
    principals: [],
    organizations: { provider: IDENTITY_PROVIDER.AUTHSU, ids: [] },
  });
  assert.equal(empty.users.size, 0);
  assert.equal(empty.organizations.size, 0);
  assert.equal(fetchSpy.mock.callCount(), 0);

  assert.equal((await tryReadUserProfile(f.env, "person"))?.displayName, "Ada");
  assert.equal(fetchSpy.mock.callCount(), 1);

  const failingEnv = {
    PROFILES: {
      getByName: () => ({
        fetch: async () => new Response(JSON.stringify({ error: "outage" }), { status: 500 }),
      }),
    },
  };
  assert.equal(await tryReadUserProfile(failingEnv, "person"), null);
});

test("resolveProfileDisplays enforces agent ownerPrincipal matching when actors are supplied", async (t) => {
  const f = createProfilesFixture(t, { installWebSocket: false });
  const bot = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "bot-owner-check");
  await seedVerifiedAgentProfile(f, {
    agentId: bot,
    ownerPrincipal: "alice",
    displayName: "Alice Bot",
    pictureUrl: "https://example.test/bot",
  });

  const resolved = await resolveProfileDisplays(f.env, {
    principals: [],
    actors: [
      { principal: "alice", actorId: bot },
      { principal: "bob", actorId: bot },
    ],
  });
  assert.deepEqual(resolved.agents, {
    [bot]: { displayName: "Alice Bot", pictureUrl: "https://example.test/bot", removed: false },
  });
  assert.deepEqual(resolved.agentPairs, {
    [JSON.stringify(["alice", bot])]: {
      displayName: "Alice Bot",
      pictureUrl: "https://example.test/bot",
      removed: false,
    },
  });

  const onlyMismatched = await resolveProfileDisplays(f.env, {
    principals: [],
    actors: [{ principal: "bob", actorId: bot }],
  });
  assert.deepEqual(onlyMismatched, { users: {}, agents: {}, agentPairs: {} });
});

test("enrichAccessProfiles returns 503 profile_unavailable when Profiles DO fails", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const failingEnv = {
    PROFILES: {
      getByName: () => ({
        fetch: async () => new Response(JSON.stringify({ error: "outage" }), { status: 500 }),
      }),
    },
    PAGES_AUTHSU_URL: "https://auth.example",
  };
  const response = await enrichAccessProfiles(
    failingEnv,
    Response.json({
      owner: { principal: "owner", displayName: "Old owner" },
      members: [{ principal: "member", role: "viewer", displayName: "Old member" }],
    }),
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "Profile service temporarily unavailable",
    code: "profile_unavailable",
    retryable: true,
  });
  assert.ok(logs.length > 0, "expected outage to be logged");
});

test("enrichAccessProfiles replaces collaborator display_name snapshots without disclosing bare grants", async (t) => {
  const f = createProfilesFixture(t, { installWebSocket: false });
  await seedUserProfile(f, { principal: "confirmed", displayName: "Live Collaborator" });
  await seedUserProfile(f, { principal: "bare", displayName: "Private Bare" });
  const response = await enrichAccessProfiles(
    { PROFILES: f.namespace, PAGES_AUTHSU_URL: "https://auth.example" },
    Response.json({
      collaborators: [
        { principal: "confirmed", role: "editor", display_name: "Stale Name", email: "c@test" },
        { principal: "cleared", role: "viewer", display_name: "Old Name" },
        { principal: "bare", role: "editor" },
      ],
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    collaborators: [
      {
        principal: "confirmed",
        role: "editor",
        email: "c@test",
        display_name: "Live Collaborator",
      },
      { principal: "cleared", role: "viewer" },
      { principal: "bare", role: "editor" },
    ],
  });

  // A bare member row never discloses even when the same principal was fetched for another field.
  const overlapping = await enrichAccessProfiles(
    { PROFILES: f.namespace, PAGES_AUTHSU_URL: "https://auth.example" },
    Response.json({
      owner: { principal: "bare", displayName: "Owner Snapshot" },
      members: [{ principal: "bare", role: "editor" }],
    }),
  );
  assert.equal(overlapping.status, 200);
  assert.deepEqual(await overlapping.json(), {
    owner: { principal: "bare", displayName: "Private Bare" },
    members: [{ principal: "bare", role: "editor", displayName: null }],
  });
});

test("enrichAccessProfiles enriches snake_case organization_access from Profiles DO and fails closed on outage", async (t) => {
  const f = createProfilesFixture(t, { installWebSocket: false });
  await seedOrganizationProfile(f, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: "org-1",
    displayName: "Renamed Org",
  });
  await seedOrganizationProfile(f, {
    provider: IDENTITY_PROVIDER.KILO,
    organizationId: "org-1",
    displayName: "Wrong Provider Org",
  });
  await seedOrganizationProfile(f, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: "org-blank",
    displayName: "   ",
  });

  const env = { PROFILES: f.namespace, PAGES_AUTHSU_URL: "https://auth.example" };
  const live = await enrichAccessProfiles(
    env,
    Response.json({
      organization_access: { id: "org-1", name: "Stale Org", role: "editor" },
    }),
  );
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), {
    organization_access: { id: "org-1", name: "Renamed Org", role: "editor" },
  });

  for (const input of [
    { id: "org-blank", name: "Stale Blank", role: "viewer" },
    { id: "org-missing", name: "Stale Missing", role: "commenter" },
    { name: "Stale Legacy Without Id", role: "viewer" },
  ]) {
    const fallback = await enrichAccessProfiles(env, Response.json({ organization_access: input }));
    assert.equal(fallback.status, 200);
    assert.equal((await fallback.json()).organization_access.name, "Organization");
  }

  const unbound = await enrichAccessProfiles(
    {},
    Response.json({
      organization_access: { id: "org-1", name: "Stale Unbound", role: "editor" },
    }),
  );
  assert.equal(unbound.status, 200);
  assert.deepEqual(await unbound.json(), {
    organization_access: { id: "org-1", name: "Organization", role: "editor" },
  });

  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const failingEnv = {
    PROFILES: {
      getByName: () => ({
        fetch: async () => new Response(JSON.stringify({ error: "outage" }), { status: 500 }),
      }),
    },
    PAGES_AUTHSU_URL: "https://auth.example",
  };
  const outage = await enrichAccessProfiles(
    failingEnv,
    Response.json({
      organization_access: { id: "org-1", name: "Stale Org", role: "editor" },
    }),
  );
  assert.equal(outage.status, 503);
  assert.deepEqual(await outage.json(), {
    error: "Profile service temporarily unavailable",
    code: "profile_unavailable",
    retryable: true,
  });
  assert.ok(logs.length > 0, "expected outage to be logged");
});

test("bounded profile reads abort the DO request on timeout, log outages, and never emit unhandled rejections", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));

  let signalAborted = false;
  let rejectLate;
  const stalledEnv = {
    PROFILES: {
      getByName: () => ({
        fetch: (request) =>
          new Promise((_, reject) => {
            rejectLate = reject;
            request.signal.addEventListener("abort", () => {
              signalAborted = true;
            });
          }),
      }),
    },
  };

  const pendingRead = tryReadProfiles(stalledEnv, { principals: ["user:a"] });
  t.mock.timers.tick(PROFILE_READ_TIMEOUT_MS);
  const degraded = await pendingRead;
  assert.equal(signalAborted, true, "expected read timeout to abort the underlying DO request");
  assert.equal(degraded.users.size, 0);
  assert.ok(logs.length > 0, "expected best-effort read timeout to be logged");

  // Rejecting the lost branch after timeout must not surface an unhandled rejection.
  rejectLate(new Error("late failure after timeout"));
  await Promise.resolve();

  let rejectWrapped;
  const wrapped = withProfileRead(
    new Promise((_, reject) => {
      rejectWrapped = reject;
    }),
  );
  t.mock.timers.tick(PROFILE_READ_TIMEOUT_MS);
  await assert.rejects(wrapped, /Profile read timed out/);
  rejectWrapped(new Error("late wrapped failure"));
  await Promise.resolve();
});
