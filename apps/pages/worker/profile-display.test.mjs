import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { formatAgentId } from "../model/agent-id.ts";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import {
  upsertUserProfile,
  upsertVerifiedAgentProfile,
  upsertOrganizationProfile,
} from "./principal-profiles-store.ts";
import {
  enrichAccessProfiles,
  PROFILE_READ_TIMEOUT_MS,
  resolveProfileDisplays,
  resolveVersionedProfileDisplays,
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
  const db = sqliteD1(t).open();
  const actorId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "agent-1");
  await upsertUserProfile(db, { principal: "person", displayName: "Person" });
  await upsertVerifiedAgentProfile(db, {
    agentId: actorId,
    ownerPrincipal: "person",
    displayName: "Agent",
  });
  const before = db.calls;
  assert.deepEqual(
    await resolveVersionedProfileDisplays(db, {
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
  assert.equal(db.calls - before, 2);
  assert.deepEqual(await resolveVersionedProfileDisplays(db, { principals: [], agentIds: [] }), {
    users: {},
    agents: {},
  });
  assert.deepEqual(
    await resolveVersionedProfileDisplays(undefined, { principals: ["person"], agentIds: [] }),
    { users: {}, agents: {} },
  );
  db.mode = "fail";
  await assert.rejects(
    resolveVersionedProfileDisplays(db, { principals: ["person"], agentIds: [] }),
  );
});

test("profile resolver batches already-admitted keys, including historical agents", async (t) => {
  const db = sqliteD1(t).open();
  const actorId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "agent-1");
  await upsertUserProfile(db, { principal: "person", displayName: "Current", removed: true });
  await upsertVerifiedAgentProfile(db, {
    agentId: actorId,
    ownerPrincipal: "person",
    displayName: "Agent",
    pictureUrl: "https://example.test/a",
  });
  const calls = db.calls;
  const many = Array.from({ length: 205 }, (_, i) => `missing-${i}`);
  const profiles = await resolveProfileDisplays(db, {
    principals: ["person", ...many],
    agentIds: [actorId],
  });
  assert.deepEqual(profiles, {
    users: { person: { displayName: "Current", pictureUrl: null, removed: true } },
    agents: {
      [actorId]: { displayName: "Agent", pictureUrl: "https://example.test/a", removed: false },
    },
  });
  assert.equal(db.calls - calls, 4, "three user batches and one agent batch");
  const admitted = await resolveProfileDisplays(db, {
    principals: [],
    agentIds: [actorId],
  });
  assert.deepEqual(admitted.agents[actorId], {
    displayName: "Agent",
    pictureUrl: "https://example.test/a",
    removed: false,
  });
  assert.deepEqual(await resolveProfileDisplays(db, { principals: [], agentIds: [] }), {
    users: {},
    agents: {},
  });
  assert.deepEqual(
    await resolveProfileDisplays(undefined, { principals: ["person"], agentIds: [] }),
    { users: {}, agents: {} },
  );
});

test("sharing responses replace snapshots without disclosing unrequested profiles", async (t) => {
  const db = sqliteD1(t).open();
  await upsertUserProfile(db, {
    principal: "owner",
    displayName: "New owner",
    pictureUrl: "https://example.test/owner",
  });
  await upsertUserProfile(db, {
    principal: "bare",
    displayName: "Private",
    pictureUrl: "https://example.test/private",
  });
  await upsertOrganizationProfile(db, {
    provider: IDENTITY_PROVIDER.AUTHSU,
    organizationId: "org",
    displayName: "Current org",
  });
  await upsertOrganizationProfile(db, {
    provider: IDENTITY_PROVIDER.KILO,
    organizationId: "org",
    displayName: "Wrong provider",
  });
  const response = await enrichAccessProfiles(
    { DB: db, PAGES_AUTHSU_URL: "https://auth.example" },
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
