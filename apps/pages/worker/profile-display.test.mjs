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
  resolveVersionedProfileDisplays,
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

test("Page profile resolver returns revisions without extra reads or missing rows", async (t) => {
  const f = createProfilesFixture(t, { installWebSocket: false });
  const actorId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "agent-1");
  await seedUserProfile(f, { principal: "person", displayName: "Person" });
  await seedVerifiedAgentProfile(f, {
    agentId: actorId,
    ownerPrincipal: "person",
    displayName: "Agent",
  });
  const fetchSpy = t.mock.method(f.profiles, "fetch");
  const sqlSpy = t.mock.method(f.storage.sql, "exec");
  assert.deepEqual(
    await resolveVersionedProfileDisplays(f.env, {
      principals: ["person", "missing"],
      agentIds: [actorId],
    }),
    {
      users: { person: { displayName: "Person", pictureUrl: null, removed: false, revision: 1 } },
      agents: {
        [actorId]: { displayName: "Agent", pictureUrl: null, removed: false, revision: 1 },
      },
    },
  );
  assert.equal(fetchSpy.mock.callCount(), 1);
  assert.equal(sqlSpy.mock.callCount(), 2);
  assert.deepEqual(await resolveVersionedProfileDisplays(f.env, { principals: [], agentIds: [] }), {
    users: {},
    agents: {},
  });
  assert.equal(fetchSpy.mock.callCount(), 1);
  assert.deepEqual(
    await resolveVersionedProfileDisplays(undefined, { principals: ["person"], agentIds: [] }),
    { users: {}, agents: {} },
  );
  const failingEnv = {
    PROFILES: {
      getByName: () => ({
        fetch: async () =>
          new Response(JSON.stringify({ error: "profile outage" }), { status: 500 }),
      }),
    },
  };
  await assert.rejects(
    resolveVersionedProfileDisplays(failingEnv, { principals: ["person"], agentIds: [] }),
  );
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
