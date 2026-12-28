import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authsuDirectory,
  authsuOrganizationId,
  AUTHSU_MEMBERSHIP_SECONDS,
} from "./authsu-directory.ts";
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
