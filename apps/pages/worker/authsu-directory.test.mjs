import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authsuDirectory,
  authsuOrganizationId,
  AUTHSU_MEMBERSHIP_SECONDS,
} from "./authsu-directory.ts";
import {
  AUTHSU_ORG_ADMIN_ROLE,
  AUTHSU_ROLES_CLAIM,
  authsuIsOrgAdmin,
  authsuRoles,
  hasAuthsuOrgAdminRole,
} from "./authsu-config.ts";
import { authsuClientSecret, basicAuthorization } from "./authsu-http.ts";

test("authsu membership evidence is independent of the client secret", () => {
  const org = "0190a0b0-0000-7000-8000-00000000a001";
  for (const secret of [undefined, "short", "a".repeat(40)]) {
    const directory = authsuDirectory({
      PAGES_AUTHSU_URL: "https://auth.example",
      PAGES_AUTHSU_CLIENT_SECRET: secret,
    });
    assert.equal(directory.provider, "authsu");
    assert.equal(directory.namespace, "user:authsu");
    assert.equal(directory.evidenceSeconds, AUTHSU_MEMBERSHIP_SECONDS);
    assert.deepEqual(directory.memberships({ organizationId: ` ${org} ` }), {
      organizations: [{ id: org, name: "Your organization" }],
    });
    for (const organizationId of [undefined, "", " ", 7, "x".repeat(129)])
      assert.deepEqual(directory.memberships({ organizationId }).organizations, []);
  }
  assert.equal(authsuOrganizationId({ extensionClaims: { oid: " org " } }), "org");
  assert.equal(authsuOrganizationId({ oid: "org" }), "org");
});

const SECRET = "directory-client-secret-0123456789abcdef";

test("Basic credentials are form-urlencoded before base64, as RFC 6749 says", () => {
  const secret = "a b+c/d:e%f&g=h~i!j*k(l)m'n;o@p#q$r,s?t[u]v{w}x";
  const header = basicAuthorization(secret);
  const [id, value] = Buffer.from(header.slice("Basic ".length), "base64").toString().split(":");
  assert.equal(id, "app.susu.dev");
  assert.equal(decodeURIComponent(value.replaceAll("+", " ")), secret);
  assert.ok(!value.includes(" "));
});

test("the client secret is 32 to 256 visible ASCII characters", () => {
  const ok = ["a".repeat(32), "a".repeat(256), "!".repeat(40), "~".repeat(40), SECRET];
  for (const secret of ok)
    assert.equal(authsuClientSecret({ PAGES_AUTHSU_CLIENT_SECRET: secret }), secret);
  for (const secret of [
    undefined,
    null,
    "",
    7,
    "a".repeat(31),
    "a".repeat(257),
    `${"a".repeat(40)} `,
    ` ${"a".repeat(40)}`,
    `${"a".repeat(20)} ${"a".repeat(20)}`,
    `${"a".repeat(40)}\n`,
    `${"a".repeat(40)}é`,
  ])
    assert.equal(authsuClientSecret({ PAGES_AUTHSU_CLIENT_SECRET: secret }), null, String(secret));
  assert.equal(authsuClientSecret(undefined), null);
});

test("authsuRoles and authsuIsOrgAdmin parse strictly and fail closed", () => {
  assert.equal(AUTHSU_ROLES_CLAIM, "roles");
  assert.equal(AUTHSU_ORG_ADMIN_ROLE, "org:admin");

  assert.deepEqual(
    authsuRoles({
      stringArrayExtensionClaims: { roles: [" platform:admin ", "org:admin", "org:admin", "", 7] },
      roles: ["ignored"],
    }),
    ["org:admin", "platform:admin"],
  );
  assert.deepEqual(
    authsuRoles({ stringArrayExtensionClaims: { roles: [] }, roles: ["org:admin"] }),
    [],
  );
  assert.deepEqual(authsuRoles({ roles: ["custom:role", "org:admin"] }), [
    "custom:role",
    "org:admin",
  ]);
  for (const malformed of [
    undefined,
    null,
    {},
    { roles: "org:admin" },
    { roles: { a: 1 } },
    { roles: 7 },
  ]) {
    assert.deepEqual(authsuRoles(malformed), []);
    assert.equal(authsuIsOrgAdmin(malformed), false);
  }

  // Strictly "org:admin" grants org-admin; "platform:admin" and unknowns do not.
  assert.equal(authsuIsOrgAdmin({ roles: ["org:admin"] }), true);
  assert.equal(authsuIsOrgAdmin({ roles: ["platform:admin", "org:admin"] }), true);
  assert.equal(authsuIsOrgAdmin({ roles: ["platform:admin"] }), false);
  assert.equal(authsuIsOrgAdmin({ roles: ["admin", "org:owner", "sandbox:admin"] }), false);
  assert.equal(authsuIsOrgAdmin({ roles: [] }), false);
  assert.equal(hasAuthsuOrgAdminRole(["org:admin"]), true);
  assert.equal(hasAuthsuOrgAdminRole(["platform:admin"]), false);

  // Role count (32) and per-role length (64) bounds are enforced.
  const exact64 = "r".repeat(64);
  const over64 = "r".repeat(65);
  assert.deepEqual(authsuRoles({ roles: [exact64, over64] }), [exact64]);
  const many = Array.from({ length: 40 }, (_, i) => `role:${String(i).padStart(2, "0")}`);
  const bounded = authsuRoles({ roles: many });
  assert.equal(bounded.length, 32);
  assert.equal(Object.isFrozen(bounded), true);
  assert.equal(authsuRoles({ roles: [] }), authsuRoles(null));

  const org = "0190a0b0-0000-7000-8000-00000000a001";
  const directory = authsuDirectory({ PAGES_AUTHSU_URL: "https://auth.example" });
  assert.deepEqual(directory.memberships({ organizationId: org, isOrgAdmin: true }), {
    organizations: [{ id: org, name: "Your organization", role: "admin" }],
  });
  assert.deepEqual(directory.memberships({ organizationId: org, roles: ["org:admin"] }), {
    organizations: [{ id: org, name: "Your organization", role: "admin" }],
  });
  assert.deepEqual(directory.memberships({ organizationId: org, roles: ["platform:admin"] }), {
    organizations: [{ id: org, name: "Your organization" }],
  });
  assert.deepEqual(directory.memberships({ organizationId: org, isOrgAdmin: false }), {
    organizations: [{ id: org, name: "Your organization" }],
  });
  assert.deepEqual(directory.memberships({ organizationId: org, roles: [] }), {
    organizations: [{ id: org, name: "Your organization" }],
  });
  assert.deepEqual(directory.memberships({ isOrgAdmin: true, roles: ["org:admin"] }), {
    organizations: [],
  });
});
