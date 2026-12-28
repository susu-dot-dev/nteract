import assert from "node:assert/strict";
import { test } from "node:test";
import {
  browserAccountMenu,
  browserSessionOptions,
  initializeSignInProfiles,
  localPictureOrigin,
  settleProfileWrite,
} from "./browser-account.ts";
import { getUserProfile } from "./profiles-client.ts";
import { createProfilesFixture, seedUserProfile } from "./profiles-fixture.mjs";

test("initializeSignInProfiles writes once without overwriting existing profiles or tombstones", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  const env = { PROFILES: profiles.namespace };
  const principal = "user:authsu:person";
  assert.equal(
    await initializeSignInProfiles(env, {
      user: { principal, pictureUrl: "javascript:alert(1)" },
    }),
    0,
  );
  assert.equal(await getUserProfile(env, principal), null);
  assert.equal(
    await initializeSignInProfiles(env, {
      user: { principal, displayName: "First", pictureUrl: "https://example.test/a.png" },
    }),
    1,
  );
  await seedUserProfile(profiles, { principal, removed: true });
  assert.equal(
    await initializeSignInProfiles(env, {
      user: { principal, displayName: "Later Name" },
    }),
    0,
  );
  assert.deepEqual(await getUserProfile(env, principal), {
    principal,
    displayName: "First",
    pictureUrl: "https://example.test/a.png",
    removed: true,
  });
  assert.equal(
    await initializeSignInProfiles({}, { user: { principal, displayName: "NoProfiles" } }),
    0,
  );
});

test("blank display names are ignored and surrounding whitespace is trimmed", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  const env = { PROFILES: profiles.namespace };
  const fetchProfiles = profiles.profiles.fetch.bind(profiles.profiles);
  let calls = 0;
  t.mock.method(profiles.profiles, "fetch", (request) => {
    calls++;
    return fetchProfiles(request);
  });
  for (const blankName of ["", "   "]) {
    assert.equal(
      await initializeSignInProfiles(env, {
        user: { principal: "user:authsu:blank", displayName: blankName },
      }),
      0,
    );
  }
  assert.equal(calls, 0);
  assert.equal(
    await initializeSignInProfiles(env, {
      user: {
        principal: "user:authsu:blank",
        displayName: "",
        pictureUrl: "https://example.test/avatar.png",
      },
    }),
    1,
  );
  assert.deepEqual(await getUserProfile(env, "user:authsu:blank"), {
    principal: "user:authsu:blank",
    displayName: null,
    pictureUrl: "https://example.test/avatar.png",
    removed: false,
  });

  const padded = "user:authsu:padded";
  assert.equal(
    await initializeSignInProfiles(env, {
      user: { principal: padded, displayName: "  Ada Lovelace  " },
    }),
    1,
  );
  assert.equal((await getUserProfile(env, padded)).displayName, "Ada Lovelace");
});

test("settleProfileWrite logs failures without rejecting and holds work on ctx.waitUntil", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  await settleProfileWrite(null, Promise.reject(new Error("injected PROFILES outage")));
  assert.equal(logged.mock.callCount(), 1);

  const held = [];
  await settleProfileWrite(
    { waitUntil: (work) => held.push(work) },
    Promise.reject(new Error("deferred outage")),
  );
  assert.equal(held.length, 1);
  await held[0];
  assert.equal(logged.mock.callCount(), 2);
});

test("browserAccountMenu preserves configured links and profile picture when no server session cookie is remembered", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  const env = {
    PROFILES: profiles.namespace,
    PAGES_AUTHSU_URL: "https://auth.example",
    PAGES_ACCOUNT_LINKS: JSON.stringify([{ label: "Billing", href: "https://billing.example" }]),
  };
  const result = await browserAccountMenu(
    new Request("https://pages.example/api/auth/session"),
    env,
    {
      principal: "user:authsu:person",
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

test("local authsu mode admits matching loopback http:// pictures in session options and profile writes", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  for (const [index, origin] of [
    "http://127.0.0.1:8788",
    "http://localhost:8788",
    "http://[::1]:8788",
  ].entries()) {
    const env = {
      PROFILES: profiles.namespace,
      NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
      PAGES_AUTHSU_URL: origin,
    };
    assert.equal(localPictureOrigin(env), origin);
    assert.equal(browserSessionOptions(env).pictureOrigin, origin);
    assert.equal(browserSessionOptions(env).allowHttpsPicture, false);

    const principal = `user:local:${index}`;
    const picture = `${origin}/avatars/${index}.png`;
    assert.equal(
      await initializeSignInProfiles(env, {
        user: { principal, displayName: `Local ${index}`, pictureUrl: picture },
      }),
      1,
    );
    assert.deepEqual(await getUserProfile(env, principal), {
      principal,
      displayName: `Local ${index}`,
      pictureUrl: picture,
      removed: false,
    });
  }

  const localEnv = {
    PROFILES: profiles.namespace,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    PAGES_AUTHSU_URL: "http://127.0.0.1:8788",
  };
  assert.equal(
    await initializeSignInProfiles(localEnv, {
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

test("loopback and non-HTTPS pictures are rejected outside local mode or from mismatched origins", async (t) => {
  const profiles = createProfilesFixture(t, { installWebSocket: false });

  const prodEnv = {
    PROFILES: profiles.namespace,
    PAGES_AUTHSU_URL: "https://auth.example",
  };
  assert.equal(localPictureOrigin(prodEnv), null);
  assert.equal(browserSessionOptions(prodEnv).pictureOrigin, "https://auth.example");
  assert.equal(
    await initializeSignInProfiles(prodEnv, {
      user: { principal: "user:prod:loopback", pictureUrl: "http://127.0.0.1:8788/avatar.png" },
    }),
    0,
  );
  assert.equal(await getUserProfile(prodEnv, "user:prod:loopback"), null);

  const localEnv = {
    PROFILES: profiles.namespace,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    PAGES_AUTHSU_URL: "http://127.0.0.1:8788",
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
      await initializeSignInProfiles(localEnv, {
        user: { principal, pictureUrl: rejectedUrl },
      }),
      0,
      `expected ${rejectedUrl} to be rejected`,
    );
    assert.equal(await getUserProfile(localEnv, principal), null);
  }
});

test("browserAccountMenu excludes removed organizations and reuses prefetched organizations without extra RPCs", async () => {
  let profileReads = 0;
  const countingEnv = {
    PROFILES: {
      getByName: () => ({
        fetch: async () => {
          profileReads++;
          return Response.json({
            users: {},
            agents: {},
            organizations: {
              "authsu\0org-live": {
                provider: "authsu",
                organizationId: "org-live",
                displayName: "Live Org",
                pictureUrl: null,
                removed: false,
              },
              "authsu\0org-deleted": {
                provider: "authsu",
                organizationId: "org-deleted",
                displayName: "Deleted Org",
                pictureUrl: null,
                removed: true,
              },
            },
          });
        },
      }),
    },
  };
  const identity = {
    principal: "user:authsu:ada",
    credentialKind: "oidc",
    organizations: [
      { id: "org-live", name: "Live Org" },
      { id: "org-deleted", name: "Deleted Org" },
    ],
  };

  const fetched = await browserAccountMenu(
    new Request("https://pages.example/api/auth/session"),
    countingEnv,
    identity,
    null,
  );
  assert.deepEqual(fetched.accountMenu?.organizations, ["Live Org"]);
  assert.equal(profileReads, 1);

  const prefetched = new Map([
    [
      "org-live",
      {
        provider: "authsu",
        organizationId: "org-live",
        displayName: "Prefetched Live Org",
        pictureUrl: null,
        removed: false,
      },
    ],
    [
      "org-deleted",
      {
        provider: "authsu",
        organizationId: "org-deleted",
        displayName: "Prefetched Deleted Org",
        pictureUrl: null,
        removed: true,
      },
    ],
  ]);
  const reused = await browserAccountMenu(
    new Request("https://pages.example/api/auth/session"),
    countingEnv,
    identity,
    null,
    prefetched,
  );
  assert.deepEqual(reused.accountMenu?.organizations, ["Prefetched Live Org"]);
  assert.equal(profileReads, 1, "prefetched organizations should avoid a second Profiles DO RPC");
});
