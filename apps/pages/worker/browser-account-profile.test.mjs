import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { oidcUserProfileInitializer, initializeOidcUserProfile } from "./browser-account.ts";
import { getUserProfile, updateUserProfile } from "./principal-profiles-store.ts";

const identity = (metadata) => ({
  principal: "user:example:person",
  operator: "Browser",
  actorLabel: "person/Browser",
  scope: "viewer",
  metadata: {
    provider: "oidc",
    transport: "oidc-bearer",
    principalNamespace: "user:example",
    ...metadata,
  },
});

test("OIDC browser profiles initialize only once from a meaningful observation", async (t) => {
  const db = sqliteD1(t).open();
  const oidcEnv = { DB: db, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" };
  const anacondaEnv = {
    DB: db,
    NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example",
    NOTEBOOK_CLOUD_ANACONDA_API_KEY_USERINFO_URL: "https://anaconda.com/api/auth/sessions/whoami",
  };
  const principal = "user:example:person";
  assert.equal(
    await initializeOidcUserProfile(oidcEnv, identity({ avatarUrl: "javascript:alert(1)" })),
    false,
  );
  assert.equal(await getUserProfile(db, principal), null);
  assert.equal(
    await initializeOidcUserProfile(
      oidcEnv,
      identity({ displayName: "First", avatarUrl: "https://example.test/a.png" }),
    ),
    true,
  );
  await updateUserProfile(db, principal, { removed: true });
  assert.deepEqual(await getUserProfile(db, principal), {
    principal,
    displayName: "First",
    pictureUrl: "https://example.test/a.png",
    removed: true,
  });
  assert.equal(
    await initializeOidcUserProfile(anacondaEnv, identity({ displayName: "Later Name" })),
    false,
  );
  assert.deepEqual(await getUserProfile(db, principal), {
    principal,
    displayName: "First",
    pictureUrl: "https://example.test/a.png",
    removed: true,
  });
  assert.equal(
    await initializeOidcUserProfile(
      { NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" },
      identity({ displayName: "NoDB" }),
    ),
    false,
  );
});

test("initialization accepts provider-supplied names without fallback heuristics", async (t) => {
  const db = sqliteD1(t).open();
  const env = { DB: db, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" };
  for (const [index, displayName] of [
    "person@example.test",
    "Person <person@example.test>",
    "person\uFF20example.test",
    "user:example:3",
  ].entries()) {
    const principal = `user:example:${index}`;
    assert.equal(
      await initializeOidcUserProfile(env, {
        ...identity({ displayName, email: "person@example.test" }),
        principal,
      }),
      true,
    );
    assert.equal((await getUserProfile(db, principal)).displayName, displayName);
  }
});

test("a partial first profile is not filled from later observations", async (t) => {
  const db = sqliteD1(t).open();
  const env = { DB: db, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" };
  assert.equal(await initializeOidcUserProfile(env, identity({ displayName: "First" })), true);
  assert.equal(
    await initializeOidcUserProfile(env, identity({ avatarUrl: "https://example.test/later.png" })),
    false,
  );
  assert.equal((await getUserProfile(db, "user:example:person")).pictureUrl, null);
});

test("custom providers and custom session providers do not record generic OIDC profile observations", async (t) => {
  const db = sqliteD1(t).open();
  for (const config of [
    { PAGES_AUTHSU_URL: "https://authsu.example" },
    { PAGES_KILO_APP_URL: "https://kilo.example" },
    { PAGES_TAILSCALE_LOGINS: "person@example.test" },
  ]) {
    assert.equal(
      await initializeOidcUserProfile({ DB: db, ...config }, identity({ displayName: "Ignored" })),
      false,
    );
  }
  const customSync = oidcUserProfileInitializer(
    { DB: db, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" },
    {
      refresh: async () => {
        throw new Error("unused");
      },
    },
  );
  await customSync(identity({ displayName: "Ignored by custom provider" }));
  assert.equal(await getUserProfile(db, "user:example:person"), null);
});

test("blank and whitespace-only display names do not burn initialization or store empty strings", async (t) => {
  const db = sqliteD1(t).open();
  const env = { DB: db, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" };
  for (const blankName of ["", "   "]) {
    assert.equal(await initializeOidcUserProfile(env, identity({ displayName: blankName })), false);
  }
  assert.equal(db.calls, 0);
  assert.equal(await getUserProfile(db, "user:example:person"), null);

  // Empty displayName alongside a valid picture stores displayName: null, not "".
  assert.equal(
    await initializeOidcUserProfile(
      env,
      identity({ displayName: "", avatarUrl: "https://example.test/avatar.png" }),
    ),
    true,
  );
  assert.deepEqual(await getUserProfile(db, "user:example:person"), {
    principal: "user:example:person",
    displayName: null,
    pictureUrl: "https://example.test/avatar.png",
    removed: false,
  });

  // Surrounding whitespace is trimmed without mutating interior text.
  const padded = "user:example:padded";
  assert.equal(
    await initializeOidcUserProfile(env, {
      ...identity({ displayName: "  Ada Lovelace  " }),
      principal: padded,
    }),
    true,
  );
  assert.equal((await getUserProfile(db, padded)).displayName, "Ada Lovelace");
});

test("a profile storage failure propagates to fail authentication", async (t) => {
  const db = sqliteD1(t).open();
  db.mode = "fail";
  await assert.rejects(
    () =>
      initializeOidcUserProfile(
        { DB: db, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" },
        identity({ displayName: "Person", email: "private@example.test" }),
      ),
    /injected D1 outage/,
  );
});
