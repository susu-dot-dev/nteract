import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { kiloDirectory } from "./kilo-directory.ts";
import { DirectoryProtocolError } from "./organization-directory.ts";
import { getUserProfile } from "./profiles-client.ts";
import { createProfilesFixture, seedUserProfile } from "./profiles-fixture.mjs";

const namespace = "user:kilo-directory";
const input = {
  principal: `${namespace}:searcher`,
  organizationId: "org-one",
  credential: "private-search-proof",
};

function fixture(t) {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  const env = {
    DB: sqliteD1(t).open(),
    PROFILES: profiles.namespace,
    PAGES_KILO_APP_URL: "https://kilo.example",
    PAGES_KILO_AUDIENCE: "pages-test",
    PAGES_KILO_EXCHANGE_SECRET: "deployment-secret-0123456789-0123456789",
    PAGES_KILO_PRINCIPAL_NAMESPACE: namespace,
  };
  let response = () => Response.json({ members: [] });
  const directory = kiloDirectory(env, { fetcher: async () => response() });
  return { env, profiles, directory, respond: (fn) => (response = fn) };
}

test("Kilo directory accepts only bounded public HTTPS picture URLs", async (t) => {
  const { directory, respond } = fixture(t);
  for (const image_url of [
    undefined,
    null,
    "",
    42,
    {},
    "not a url",
    "http://avatars.example/a.png",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "blob:https://avatars.example/one",
    "https://user:pass@avatars.example/a.png",
    "https://user@avatars.example/a.png",
    `https://avatars.example/${"a".repeat(2040)}`,
    "https://localhost/a.png",
    "https://app.localhost/a.png",
    "https://printer.local/a.png",
    "https://foo.internal/a.png",
    "https://0.0.0.0/a.png",
    "https://10.0.0.1/a.png",
    "https://127.0.0.1/a.png",
    "https://169.254.169.254/a.png",
    "https://172.16.0.1/a.png",
    "https://172.31.255.255/a.png",
    "https://192.168.1.1/a.png",
    "https://100.64.0.1/a.png",
    "https://100.127.255.255/a.png",
    "https://[::1]/a.png",
    "https://[::]/a.png",
    "https://[fe80::1]/a.png",
    "https://[fc00::1]/a.png",
    "https://[fd12::1]/a.png",
    "https://[::ffff:127.0.0.1]/a.png",
  ]) {
    respond(() => Response.json({ members: [{ id: "one", name: "One", image_url }] }));
    assert.equal((await directory.resolve({ ...input, memberId: "one" })).member.imageUrl, null);
  }
  const picture = "https://avatars.example/a?s=64";
  respond(() => Response.json({ members: [{ id: "one", name: "One", image_url: picture }] }));
  assert.equal((await directory.resolve({ ...input, memberId: "one" })).member.imageUrl, picture);
});

test("Kilo directory search and resolve do not write user profiles", async (t) => {
  const { env, profiles, directory, respond } = fixture(t);
  const principal = `${namespace}:person%2Fone`;
  const picture = "https://avatars.example/person.png";
  await seedUserProfile(profiles, { principal, displayName: "Existing", removed: true });
  const calls = env.DB.calls;
  const fetchProfiles = profiles.profiles.fetch.bind(profiles.profiles);
  let profileCalls = 0;
  t.mock.method(profiles.profiles, "fetch", (request) => {
    profileCalls++;
    return fetchProfiles(request);
  });
  respond(() =>
    Response.json({
      members: [
        { id: "person/one", name: " Person One ", image_url: picture },
        { id: "email", name: "private@example.test" },
      ],
    }),
  );
  assert.deepEqual(await directory.search({ ...input, query: "person" }), {
    members: [
      { id: "person/one", name: "Person One", imageUrl: picture },
      { id: "email", name: "private@example.test", imageUrl: null },
    ],
  });
  for (const image_url of [undefined, null, "http://avatars.example/unsafe"]) {
    respond(() => Response.json({ members: [{ id: "person/one", name: "Renamed", image_url }] }));
    const result = await directory.resolve({ ...input, memberId: "person/one" });
    assert.equal(result.member.name, "Renamed");
    assert.equal(result.member.imageUrl, null);
  }
  const withQuery = "https://avatars.example/person.png?size=128";
  respond(() =>
    Response.json({ members: [{ id: "person/one", name: "Renamed", image_url: withQuery }] }),
  );
  assert.equal(
    (await directory.resolve({ ...input, memberId: "person/one" })).member.imageUrl,
    withQuery,
  );
  assert.equal(env.DB.calls, calls);
  assert.equal(profileCalls, 0);
  assert.deepEqual(await getUserProfile(env, principal), {
    principal,
    displayName: "Existing",
    pictureUrl: null,
    removed: true,
  });
  assert.equal(await getUserProfile(env, `${namespace}:email`), null);
});

test("refused and mismatched Kilo directory answers record no profiles", async (t) => {
  const { env, directory, respond } = fixture(t);
  respond(() => Response.json({ error: "invalid_proof" }, { status: 401 }));
  assert.deepEqual(await directory.search({ ...input, query: "any" }), { refused: "credential" });
  respond(() => Response.json({ members: [{ id: "wrong", name: "Wrong" }] }));
  await assert.rejects(directory.resolve({ ...input, memberId: "wanted" }), DirectoryProtocolError);
  assert.equal(await getUserProfile(env, `${namespace}:wrong`), null);
});

test("Kilo directory results do not depend on D1 or PROFILES", async (t) => {
  const { env, profiles, directory, respond } = fixture(t);
  respond(() => Response.json({ members: [] }));
  assert.deepEqual(await directory.search({ ...input, query: "nobody" }), { members: [] });
  assert.equal(env.DB.calls, 0);

  env.DB.mode = "fail";
  t.mock.method(profiles.profiles, "fetch", () => {
    throw new Error("PROFILES unavailable");
  });
  respond(() =>
    Response.json({
      members: [
        { id: "one", name: "One" },
        { id: "two", name: "Two" },
        { id: "three", name: "Three" },
      ],
    }),
  );
  const result = await directory.search({ ...input, query: "o" });
  assert.equal(result.members.length, 3);
  assert.equal(env.DB.calls, 0);
});
