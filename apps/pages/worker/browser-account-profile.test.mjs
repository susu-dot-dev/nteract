import assert from "node:assert/strict";
import { test } from "node:test";
import {
  browserAccountMenu,
  browserSessionOptions,
  localPictureOrigin,
  oidcUserProfileInitializer,
  initializeOidcUserProfile,
  upsertSignInProfiles,
} from "./browser-account.ts";
import { getUserProfile } from "./profiles-client.ts";
import { createProfilesFixture, seedUserProfile } from "./profiles-fixture.mjs";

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
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  const oidcEnv = {
    PROFILES: profiles.namespace,
    NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example",
  };
  const anacondaEnv = {
    PROFILES: profiles.namespace,
    NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example",
    NOTEBOOK_CLOUD_ANACONDA_API_KEY_USERINFO_URL: "https://anaconda.com/api/auth/sessions/whoami",
  };
  const principal = "user:example:person";
  assert.equal(
    await initializeOidcUserProfile(oidcEnv, identity({ avatarUrl: "javascript:alert(1)" })),
    false,
  );
  assert.equal(await getUserProfile(oidcEnv, principal), null);
  assert.equal(
    await initializeOidcUserProfile(
      oidcEnv,
      identity({ displayName: "First", avatarUrl: "https://example.test/a.png" }),
    ),
    true,
  );
  await seedUserProfile(profiles, { principal, removed: true });
  assert.deepEqual(await getUserProfile(oidcEnv, principal), {
    principal,
    displayName: "First",
    pictureUrl: "https://example.test/a.png",
    removed: true,
  });
  assert.equal(
    await initializeOidcUserProfile(anacondaEnv, identity({ displayName: "Later Name" })),
    false,
  );
  assert.deepEqual(await getUserProfile(oidcEnv, principal), {
    principal,
    displayName: "First",
    pictureUrl: "https://example.test/a.png",
    removed: true,
  });
  assert.equal(
    await initializeOidcUserProfile(
      { NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" },
      identity({ displayName: "NoProfiles" }),
    ),
    false,
  );
});

test("initialization accepts provider-supplied names without fallback heuristics", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  const env = { PROFILES: profiles.namespace, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" };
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
    assert.equal((await getUserProfile(env, principal)).displayName, displayName);
  }
});

test("a partial first profile can be enriched and updated by later OIDC observations while tombstones stay immutable", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  const env = { PROFILES: profiles.namespace, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" };
  assert.equal(await initializeOidcUserProfile(env, identity({ displayName: "First" })), true);
  assert.equal(
    await initializeOidcUserProfile(env, identity({ avatarUrl: "https://example.test/later.png" })),
    true,
  );
  assert.deepEqual(await getUserProfile(env, "user:example:person"), {
    principal: "user:example:person",
    displayName: "First",
    pictureUrl: "https://example.test/later.png",
    removed: false,
  });
  assert.equal(await initializeOidcUserProfile(env, identity({ displayName: "Renamed" })), true);
  assert.deepEqual(await getUserProfile(env, "user:example:person"), {
    principal: "user:example:person",
    displayName: "Renamed",
    pictureUrl: "https://example.test/later.png",
    removed: false,
  });
});

test("custom providers and custom session providers do not record generic OIDC profile observations", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  for (const config of [
    { PAGES_AUTHSU_URL: "https://authsu.example" },
    { PAGES_KILO_APP_URL: "https://kilo.example" },
    { PAGES_TAILSCALE_LOGINS: "person@example.test" },
  ]) {
    assert.equal(
      await initializeOidcUserProfile(
        { PROFILES: profiles.namespace, ...config },
        identity({ displayName: "Ignored" }),
      ),
      false,
    );
  }
  const customSync = oidcUserProfileInitializer(
    { PROFILES: profiles.namespace, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" },
    {
      refresh: async () => {
        throw new Error("unused");
      },
    },
  );
  await customSync(identity({ displayName: "Ignored by custom provider" }));
  assert.equal(await getUserProfile(profiles.env, "user:example:person"), null);
});

test("blank and whitespace-only display names do not burn initialization or store empty strings", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  const env = { PROFILES: profiles.namespace, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" };
  const fetchProfiles = profiles.profiles.fetch.bind(profiles.profiles);
  let calls = 0;
  t.mock.method(profiles.profiles, "fetch", (request) => {
    calls++;
    return fetchProfiles(request);
  });
  for (const blankName of ["", "   "]) {
    assert.equal(await initializeOidcUserProfile(env, identity({ displayName: blankName })), false);
  }
  assert.equal(calls, 0);
  assert.equal(await getUserProfile(env, "user:example:person"), null);

  // Empty displayName alongside a valid picture stores displayName: null, not "".
  assert.equal(
    await initializeOidcUserProfile(
      env,
      identity({ displayName: "", avatarUrl: "https://example.test/avatar.png" }),
    ),
    true,
  );
  assert.deepEqual(await getUserProfile(env, "user:example:person"), {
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
  assert.equal((await getUserProfile(env, padded)).displayName, "Ada Lovelace");
});

test("a profile storage failure propagates to fail authentication", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  t.mock.method(profiles.profiles, "fetch", () => {
    throw new Error("injected PROFILES outage");
  });
  await assert.rejects(
    () =>
      initializeOidcUserProfile(
        { PROFILES: profiles.namespace, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example" },
        identity({ displayName: "Person", email: "private@example.test" }),
      ),
    /injected PROFILES outage/,
  );
});

test("browserAccountMenu preserves configured links and profile picture when no server session cookie is remembered", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  const env = {
    PROFILES: profiles.namespace,
    NOTEBOOK_CLOUD_OIDC_ISSUER: "https://id.example",
    PAGES_ACCOUNT_LINKS: JSON.stringify([{ label: "Billing", href: "https://billing.example" }]),
  };
  const result = await browserAccountMenu(
    new Request("https://pages.example/api/auth/session"),
    env,
    {
      principal: "user:example:person",
      credentialKind: "oidc",
      organizations: [],
    },
    {
      displayName: "Ada",
      pictureUrl: "https://example.test/ada.png",
      removed: false,
    },
  );
  assert.deepEqual(result, {
    accountMenu: {
      links: [{ label: "Billing", href: "https://billing.example/" }],
      picture: "https://example.test/ada.png",
    },
  });
});

test("local OIDC mode admits matching loopback http:// pictures in session options and profile writes", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  for (const [index, origin] of [
    "http://127.0.0.1:8788",
    "http://localhost:8788",
    "http://[::1]:8788",
  ].entries()) {
    const env = {
      PROFILES: profiles.namespace,
      NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
      NOTEBOOK_CLOUD_OIDC_ISSUER: `${origin}/oidc`,
    };
    assert.equal(localPictureOrigin(env), origin);
    assert.equal(browserSessionOptions(env).pictureOrigin, origin);
    assert.equal(browserSessionOptions(env).allowHttpsPicture, true);

    const principal = `user:local:${index}`;
    const picture = `${origin}/avatars/${index}.png`;
    assert.equal(
      await initializeOidcUserProfile(env, {
        ...identity({ displayName: `Local ${index}`, avatarUrl: picture }),
        principal,
      }),
      true,
    );
    assert.deepEqual(await getUserProfile(env, principal), {
      principal,
      displayName: `Local ${index}`,
      pictureUrl: picture,
      removed: false,
    });
  }

  // Public HTTPS pictures remain accepted alongside local OIDC mode.
  const localEnv = {
    PROFILES: profiles.namespace,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_ISSUER: "http://127.0.0.1:8788/oidc",
  };
  assert.equal(
    await upsertSignInProfiles(localEnv, {
      user: {
        principal: "user:local:https",
        displayName: "HTTPS Avatar",
        pictureUrl: "https://cdn.example/avatar.png",
      },
    }),
    1,
  );
  assert.equal(
    (await getUserProfile(localEnv, "user:local:https")).pictureUrl,
    "https://cdn.example/avatar.png",
  );
});

test("loopback and non-HTTPS pictures are rejected outside local OIDC mode or from mismatched origins", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });

  // Outside local OIDC mode, loopback http:// issuer and pictures are refused.
  const prodEnv = {
    PROFILES: profiles.namespace,
    NOTEBOOK_CLOUD_OIDC_ISSUER: "http://127.0.0.1:8788/oidc",
  };
  assert.equal(localPictureOrigin(prodEnv), null);
  assert.equal(browserSessionOptions(prodEnv).pictureOrigin, null);
  assert.equal(
    await initializeOidcUserProfile(prodEnv, {
      ...identity({ avatarUrl: "http://127.0.0.1:8788/avatar.png" }),
      principal: "user:prod:loopback",
    }),
    false,
  );
  assert.equal(await getUserProfile(prodEnv, "user:prod:loopback"), null);

  // Even in local OIDC mode, mismatched loopback origins, credentials, private HTTPS,
  // and non-loopback HTTP URLs are rejected.
  const localEnv = {
    PROFILES: profiles.namespace,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_ISSUER: "http://127.0.0.1:8788/oidc",
  };
  for (const [index, rejectedUrl] of [
    "http://127.0.0.1:9999/avatar.png",
    "http://localhost:8788/avatar.png",
    "http://[::1]:8788/avatar.png",
    "http://user:pass@127.0.0.1:8788/avatar.png",
    "http://example.test/avatar.png",
    "https://127.0.0.1:8788/avatar.png",
    "https://10.0.0.1/avatar.png",
    "https://localhost/avatar.png",
  ].entries()) {
    const principal = `user:local:rejected-${index}`;
    assert.equal(
      await upsertSignInProfiles(localEnv, {
        user: { principal, pictureUrl: rejectedUrl },
      }),
      0,
      `expected ${rejectedUrl} to be rejected`,
    );
    assert.equal(await getUserProfile(localEnv, principal), null);
  }

  // A non-loopback http:// NOTEBOOK_CLOUD_OIDC_ISSUER never admits http:// pictures.
  const nonLoopbackEnv = {
    PROFILES: profiles.namespace,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_ISSUER: "http://issuer.example/oidc",
  };
  assert.equal(localPictureOrigin(nonLoopbackEnv), null);
  assert.equal(browserSessionOptions(nonLoopbackEnv).pictureOrigin, null);
  assert.equal(
    await upsertSignInProfiles(nonLoopbackEnv, {
      user: {
        principal: "user:non-loopback",
        pictureUrl: "http://issuer.example/avatar.png",
      },
    }),
    0,
  );
  assert.equal(await getUserProfile(nonLoopbackEnv, "user:non-loopback"), null);
});
